import { afterEach, describe, expect, it } from "vitest";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

import * as lintApi from "../src/lint.js";
import {
  CLI_ENTRY,
  REPO_ROOT,
  V4_FIXTURE,
  createTempTracker,
  createV4Project,
  hasLanguageServiceSpec,
  runCli,
  runNode,
  writeProjectFile,
} from "./helpers/verification.js";
import type {
  BaselineFile,
  Diagnostic,
  LintOptions,
  LintResult,
  ResolvedConfig,
  RuleMeta,
  TwlinterConfig,
} from "../src/lint.js";

const tracker = createTempTracker();

afterEach(() => {
  tracker.cleanup();
});

function normalizeDiagnostics(result: LintResult) {
  return result.diagnostics
    .map((diagnostic) => ({
      file: diagnostic.file,
      line: diagnostic.line,
      column: diagnostic.column,
      rule: diagnostic.rule,
      severity: diagnostic.severity,
      message: diagnostic.message,
    }))
    .sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
}

describe("F-011 rootDir isolation and overrides", () => {
  it("uses explicit rootDir for config/overrides/reported paths while cwd changes", async () => {
    const dirA = createV4Project(tracker);
    const dirB = createV4Project(tracker);
    mkdirSync(path.join(dirA, "src"));
    mkdirSync(path.join(dirA, "other"));
    mkdirSync(path.join(dirB, "src"));
    writeProjectFile(dirA, "src/a.tsx", 'const A = <div className="p-4 p-4" />;\n');
    writeProjectFile(dirA, "other/b.tsx", 'const B = <div className="p-4 p-4" />;\n');
    writeProjectFile(dirB, "src/a.tsx", 'const A = <div className="p-4 p-4" />;\n');
    writeProjectFile(
      dirA,
      "twlinter.config.json",
      JSON.stringify({
        rules: { "no-duplicate-utilities": "warn" },
        overrides: [{ files: ["src/**"], rules: { "no-duplicate-utilities": "off" } }],
      }),
    );
    writeProjectFile(
      dirB,
      "twlinter.config.json",
      JSON.stringify({ rules: { "no-duplicate-utilities": "warn" } }),
    );

    const originalCwd = process.cwd();
    try {
      const pendingA = lintApi.lintProject({ rootDir: dirA, cache: false, workers: 1 });
      process.chdir(dirB);
      const pendingB = lintApi.lintProject({ rootDir: dirB, cache: false, workers: 1 });
      const [resultA, resultB] = await Promise.all([pendingA, pendingB]);

      expect(resultA.rootDir).toBe(dirA);
      expect(resultB.rootDir).toBe(dirB);
      expect(resultA.diagnostics.every((diagnostic) => !path.isAbsolute(diagnostic.file))).toBe(
        true,
      );
      expect(resultA.diagnostics.every((diagnostic) => !diagnostic.file.startsWith(".."))).toBe(
        true,
      );
      expect(
        resultA.diagnostics.some(
          (diagnostic) =>
            diagnostic.file === "other/b.tsx" && diagnostic.rule === "no-duplicate-utilities",
        ),
      ).toBe(true);
      expect(
        resultA.diagnostics.some(
          (diagnostic) =>
            diagnostic.file === "src/a.tsx" && diagnostic.rule === "no-duplicate-utilities",
        ),
      ).toBe(false);
      expect(
        resultB.diagnostics.some(
          (diagnostic) =>
            diagnostic.file === "src/a.tsx" && diagnostic.rule === "no-duplicate-utilities",
        ),
      ).toBe(true);
      expect(resultB.diagnostics.every((diagnostic) => diagnostic.file === "src/a.tsx")).toBe(true);
    } finally {
      process.chdir(originalCwd);
    }
  }, 30_000);
});

describe("F-027 persistent incremental cache", () => {
  it("hits warm files, invalidates changed files and global dependencies", async () => {
    const dir = createV4Project(tracker);
    const cacheDir = tracker.dir("twlinter-cache-");
    writeProjectFile(dir, "a.tsx", 'const A = <div className="p-4 p-4" />;\n');
    writeProjectFile(dir, "b.tsx", 'const B = <div className="p-4 p-4" />;\n');
    const baseOptions = { rootDir: dir, noConfig: true, cache: true, cacheDir, workers: 1 };

    const cold = await lintApi.lintProject(baseOptions);
    expect(cold.cache).toMatchObject({ enabled: true, hits: 0, invalidated: 0 });
    expect(cold.cache?.misses).toBeGreaterThanOrEqual(2);
    expect(existsSync(path.join(cacheDir, "cache-v1.json"))).toBe(true);

    const warm = await lintApi.lintProject(baseOptions);
    expect(warm.cache).toMatchObject({ enabled: true, hits: 3, misses: 0, invalidated: 0 });
    expect(normalizeDiagnostics(warm)).toEqual(normalizeDiagnostics(cold));

    writeFileSync(path.join(dir, "a.tsx"), 'const A = <div className="px-4 py-4" />;\n', "utf8");
    const afterFileEdit = await lintApi.lintProject(baseOptions);
    expect(afterFileEdit.cache).toMatchObject({
      enabled: true,
      hits: 2,
      misses: 1,
      invalidated: 0,
    });
    expect(
      afterFileEdit.diagnostics.some(
        (diagnostic) =>
          diagnostic.file === "a.tsx" && diagnostic.rule === "prefer-shorthand-spacing",
      ),
    ).toBe(true);
    expect(
      afterFileEdit.diagnostics.some(
        (diagnostic) => diagnostic.file === "a.tsx" && diagnostic.rule === "no-duplicate-utilities",
      ),
    ).toBe(false);
    expect(
      afterFileEdit.diagnostics.some(
        (diagnostic) => diagnostic.file === "b.tsx" && diagnostic.rule === "no-duplicate-utilities",
      ),
    ).toBe(true);

    // Simulate a tool version change by editing the persisted cache metadata.
    const cacheFile = path.join(cacheDir, "cache-v1.json");
    const persisted = JSON.parse(readFileSync(cacheFile, "utf8"));
    persisted.toolVersion = "0.0.0-verify";
    writeFileSync(cacheFile, JSON.stringify(persisted), "utf8");
    const afterVersion = await lintApi.lintProject(baseOptions);
    expect(afterVersion.cache).toMatchObject({
      enabled: true,
      hits: 0,
      misses: 3,
    });
    expect(afterVersion.cache?.invalidated).toBeGreaterThanOrEqual(3);
    expect(normalizeDiagnostics(afterVersion)).toEqual(normalizeDiagnostics(afterFileEdit));

    writeFileSync(path.join(dir, "app.css"), '@import "tailwindcss";\n/* changed */\n', "utf8");
    const afterCssEdit = await lintApi.lintProject(baseOptions);
    expect(afterCssEdit.cache).toMatchObject({
      enabled: true,
      hits: 0,
      misses: 3,
    });
    expect(afterCssEdit.cache?.invalidated).toBeGreaterThanOrEqual(3);
    expect(normalizeDiagnostics(afterCssEdit)).toEqual(normalizeDiagnostics(afterVersion));
  }, 45_000);

  it("invalidates all entries when the config file changes", async () => {
    const dir = createV4Project(tracker);
    const cacheDir = tracker.dir("twlinter-cache-cfg-");
    writeProjectFile(dir, "a.tsx", 'const A = <div className="p-4 p-4" />;\n');
    writeProjectFile(
      dir,
      "twlinter.config.json",
      JSON.stringify({ rules: { "no-duplicate-utilities": "warn" } }),
    );
    const options = { rootDir: dir, cache: true, cacheDir, workers: 1 };

    const cold = await lintApi.lintProject(options);
    const warm = await lintApi.lintProject(options);
    expect(warm.cache?.hits).toBeGreaterThan(0);
    expect(
      cold.diagnostics.some(
        (diagnostic) =>
          diagnostic.rule === "no-duplicate-utilities" && diagnostic.severity === "warning",
      ),
    ).toBe(true);

    writeProjectFile(
      dir,
      "twlinter.config.json",
      JSON.stringify({ rules: { "no-duplicate-utilities": "error" }, ignore: [] }),
    );
    const afterConfig = await lintApi.lintProject(options);
    expect(afterConfig.cache?.hits).toBe(0);
    expect(afterConfig.cache?.invalidated).toBeGreaterThanOrEqual(2);
    expect(
      afterConfig.diagnostics.some(
        (diagnostic) =>
          diagnostic.rule === "no-duplicate-utilities" && diagnostic.severity === "error",
      ),
    ).toBe(true);
  }, 45_000);

  it("uses TWLINTER_CACHE_DIR and bypasses the cache with --no-cache", async () => {
    const dir = createV4Project(tracker);
    writeProjectFile(dir, "a.tsx", 'const A = <div className="p-4 p-4" />;\n');
    const envCache = tracker.dir("twlinter-env-cache-");
    const previous = process.env.TWLINTER_CACHE_DIR;
    process.env.TWLINTER_CACHE_DIR = envCache;
    try {
      const result = await lintApi.lintProject({
        rootDir: dir,
        noConfig: true,
        cache: true,
        workers: 1,
      });
      expect(result.cache?.enabled).toBe(true);
      expect(existsSync(path.join(envCache, "cache-v1.json"))).toBe(true);
    } finally {
      if (previous === undefined) delete process.env.TWLINTER_CACHE_DIR;
      else process.env.TWLINTER_CACHE_DIR = previous;
    }

    const bypassCache = tracker.dir("twlinter-bypass-cache-");
    const cli = runCli(
      ["--json", "--no-cache", "--root", dir, "--files", "a.tsx", "--workers", "1"],
      { env: { TWLINTER_CACHE_DIR: bypassCache } },
    );
    expect(cli.status).toBe(1);
    const parsed = JSON.parse(cli.stdout);
    expect("cache" in parsed).toBe(false);
    expect(existsSync(path.join(bypassCache, "cache-v1.json"))).toBe(false);
  }, 45_000);
});

describe("F-067 programmatic API exports", () => {
  it("exports functions, catalog, reporters and types", () => {
    expect(typeof lintApi.lintProject).toBe("function");
    expect(typeof lintApi.loadConfig).toBe("function");
    expect(typeof lintApi.resolveConfig).toBe("function");
    expect(typeof lintApi.runDoctor).toBe("function");
    expect(Array.isArray(lintApi.RULE_CATALOG)).toBe(true);
    expect(Array.isArray(lintApi.RULE_IDS)).toBe(true);
    expect(lintApi.RULE_BY_ID.size).toBe(lintApi.RULE_CATALOG.length);
    expect(typeof lintApi.isRuleId).toBe("function");
    expect(typeof lintApi.ruleMeta).toBe("function");
    expect(typeof lintApi.validateConfig).toBe("function");
    expect(typeof lintApi.configWarnings).toBe("function");
    expect(typeof lintApi.configErrors).toBe("function");
    expect(typeof lintApi.validateRuleOptions).toBe("function");
    expect(typeof lintApi.filterSuppressed).toBe("function");
    expect(typeof lintApi.createSuppressionMatcher).toBe("function");
    expect(typeof lintApi.applyBaseline).toBe("function");
    expect(typeof lintApi.baselineEntriesFor).toBe("function");
    expect(typeof lintApi.loadBaseline).toBe("function");
    expect(typeof lintApi.writeBaseline).toBe("function");
    expect(typeof lintApi.renderJson).toBe("function");
    expect(typeof lintApi.renderPretty).toBe("function");
    expect(typeof lintApi.renderGithub).toBe("function");
    expect(typeof lintApi.renderSarif).toBe("function");
    expect(typeof lintApi.renderNdjson).toBe("function");
    expect(typeof lintApi.chooseWorkerCount).toBe("function");
    expect(typeof lintApi.cleanupProjectTempFiles).toBe("function");
    expect(typeof lintApi.clearValidationStateCache).toBe("function");
    expect(typeof lintApi.TOOL_VERSION).toBe("string");

    const pkg = JSON.parse(readFileSync(path.join(REPO_ROOT, "package.json"), "utf8"));
    expect(pkg.exports["./lint"]).toEqual({
      types: "./dist/lint.d.ts",
      default: "./dist/lint.js",
    });

    const catalog: readonly RuleMeta[] = lintApi.RULE_CATALOG;
    const resolved: ResolvedConfig = lintApi.resolveConfig(null);
    expect(catalog.length).toBeGreaterThan(0);
    expect(resolved.all).toHaveLength(catalog.length);

    const config: TwlinterConfig = { rules: { "no-raw-colors": "off" } };
    expect(
      lintApi.resolveConfig(config).enabled.some((rule) => rule.meta.id === "no-raw-colors"),
    ).toBe(false);

    const baseline: BaselineFile = { schemaVersion: 1, entries: [] };
    expect(baseline.entries).toEqual([]);

    const options: LintOptions = {
      rootDir: V4_FIXTURE,
      noConfig: true,
      cache: false,
      workers: 1,
    };
    expect(options.workers).toBe(1);
  });

  it("lints from an imported API call while cwd is elsewhere", async () => {
    const root = createV4Project(tracker);
    writeProjectFile(root, "a.tsx", 'const A = <div className="p-4 p-4" />;\n');
    const otherCwd = tracker.dir("twlinter-other-cwd-");
    const originalCwd = process.cwd();
    process.chdir(otherCwd);
    try {
      const options: LintOptions = { rootDir: root, noConfig: true, cache: false, workers: 1 };
      const result: LintResult = await lintApi.lintProject(options);
      const diagnostic: Diagnostic | undefined = result.diagnostics.find(
        (entry) => entry.rule === "no-duplicate-utilities",
      );
      expect(diagnostic?.file).toBe("a.tsx");
      expect(result.rootDir).toBe(root);
      expect(result.diagnostics.every((entry) => !entry.file.startsWith(".."))).toBe(true);
    } finally {
      process.chdir(originalCwd);
    }
  }, 30_000);
});

describe("F-016 lazy loading", () => {
  it("does not load heavy dependencies for --version/--help/--rules", () => {
    const dir = tracker.dir("twlinter-hook-");
    const hookPath = path.join(dir, "hook.mjs");
    const loaderPath = path.join(dir, "loader.mjs");
    const logPath = path.join(dir, "loaded.log");
    writeFileSync(
      hookPath,
      [
        'import * as moduleApi from "node:module";',
        'import { appendFileSync } from "node:fs";',
        "const log = process.env.TW_VERIFY_LOG;",
        'function record(specifier) { if (log) appendFileSync(log, specifier + "\\n"); }',
        'if (typeof moduleApi.registerHooks === "function") {',
        "  moduleApi.registerHooks({",
        "    resolve(specifier, context, nextResolve) { record(specifier); return nextResolve(specifier, context); },",
        "  });",
        '} else if (typeof moduleApi.register === "function") {',
        '  moduleApi.register(new URL("./loader.mjs", import.meta.url).href, { data: { log } });',
        "}",
        "",
      ].join("\n"),
      "utf8",
    );
    writeFileSync(
      loaderPath,
      [
        'import { appendFileSync } from "node:fs";',
        "let log;",
        "export function initialize(data) { log = data.log; }",
        "export async function resolve(specifier, context, nextResolve) {",
        '  if (log) appendFileSync(log, specifier + "\\n");',
        "  return nextResolve(specifier, context);",
        "}",
        "",
      ].join("\n"),
      "utf8",
    );

    const runWithLog = (args: string[]) => {
      if (existsSync(logPath)) writeFileSync(logPath, "", "utf8");
      const started = Date.now();
      const result = runNode(["--import", hookPath, "--import", "tsx", CLI_ENTRY, ...args], {
        env: { TW_VERIFY_LOG: logPath },
      });
      const specs = existsSync(logPath)
        ? readFileSync(logPath, "utf8")
            .split("\n")
            .map((line) => line.trim())
            .filter(Boolean)
        : [];
      return { result, specs, elapsed: Date.now() - started };
    };

    for (const args of [["--version"], ["--help"], ["--rules", "--json"]]) {
      const { result, specs, elapsed } = runWithLog(args);
      expect(result.status).toBe(0);
      expect(hasLanguageServiceSpec(specs), args.join(" ")).toEqual([]);
      expect(specs.length, args.join(" ")).toBeLessThan(300);
      expect(elapsed, args.join(" ")).toBeLessThan(10_000);
    }

    const scan = runWithLog(["--json", "--root", V4_FIXTURE, "--no-cache", "--workers", "1"]);
    expect([0, 1]).toContain(scan.result.status);
    expect(scan.specs.length).toBeGreaterThan(200);
    const loadedSpecs = scan.specs.join("\n");
    expect(loadedSpecs).toContain("tailwindcss");
    expect(loadedSpecs).toContain("@babel/parser");
  }, 45_000);
});

describe("F-044 worker heuristic", () => {
  it("scales worker count by candidates, bytes, cpus and explicit override", () => {
    const choose = lintApi.chooseWorkerCount;
    expect(choose(0, 0, 8)).toBe(1);
    expect(choose(1, 0, 8)).toBe(1);
    expect(choose(22, 1024, 8)).toBe(1);
    expect(choose(50, 1024, 8)).toBe(1);
    expect(choose(511, 1024, 8)).toBe(1);
    expect(choose(512, 1024, 8)).toBe(2);
    expect(choose(1024, 1024, 8)).toBe(4);
    expect(choose(1024, 1024, 1)).toBe(1);
    expect(choose(500, 9 * 1024 * 1024, 8)).toBe(2);
    expect(choose(50, 1024, 8, 4)).toBe(4);
    expect(choose(8, 1024, 4, 100)).toBe(4);
    expect(choose(100, 1024, 32, 64)).toBe(16);
  });
});

// F-100 is a memory/streaming scaling finding; it is documented in the
// verification report as not directly asserted here to keep this suite bounded.
