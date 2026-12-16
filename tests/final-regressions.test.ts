import { afterEach, describe, expect, it } from "vitest";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";

import { lintProject } from "../src/core/lint-project.js";
import { rules as pluginRules } from "../src/plugin.js";
import { RULE_CATALOG } from "../src/rules/catalog.js";
import { renderSarif } from "../src/reporters/sarif.js";
import { shouldUseColor } from "../src/core/color.js";
import { computeFixes, applyFixChanges } from "../src/core/apply-fixes.js";
import { parseArgs } from "../src/cli.js";
import { resolveCssEntry } from "../src/discovery/resolve-css-entry.js";
import { dispatchDaemonRequest } from "../src/daemon.js";
import { runCli, parseJson } from "./helpers/verification.js";

const require = createRequire(import.meta.url);

const tmpDirs: string[] = [];
function tmpDir(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tmpDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function v4Project(prefix: string, css = '@import "tailwindcss";\n'): string {
  const dir = tmpDir(prefix);
  writeFileSync(
    path.join(dir, "package.json"),
    JSON.stringify({ name: "x", private: true, dependencies: { tailwindcss: "^4.3.3" } }),
  );
  mkdirSync(path.join(dir, "node_modules"), { recursive: true });
  symlinkSync(
    path.dirname(require.resolve("tailwindcss/package.json")),
    path.join(dir, "node_modules", "tailwindcss"),
    "dir",
  );
  writeFileSync(path.join(dir, "src.css"), css);
  return dir;
}

describe("final audit regressions", () => {
  it("custom rules run on marker-free files, know their suppression ids, and bypass cache", async () => {
    const dir = v4Project("tw-final-custom-");
    const file = path.join(dir, "src", "Plain.tsx");
    mkdirSync(path.join(dir, "src"), { recursive: true });
    writeFileSync(
      file,
      "// twlint-disable-next-line my-rule\nexport const X = 1;\nexport const Y = 2;\n",
    );
    let message = "FIRST";
    const makeRule = () => [
      {
        meta: {
          id: "my-rule",
          description: "Custom test rule",
          type: "problem" as const,
          defaultSeverity: "warn" as const,
          capability: "text" as const,
        },
        check: (text: string) => [
          {
            file,
            line: 3,
            column: 1,
            rule: "my-rule",
            severity: "warning" as const,
            message: `${message} ${text.length}`,
            source: "tw",
          },
        ],
      },
    ];
    const first = await lintProject({
      rootDir: dir,
      files: ["src/Plain.tsx"],
      noConfig: true,
      cache: true,
      customRules: makeRule(),
    });
    expect(first.diagnostics.some((d) => d.rule === "my-rule" && d.line === 3)).toBe(true);
    expect(first.warnings ?? []).not.toContainEqual(
      expect.stringContaining('Unknown rule "my-rule"'),
    );
    expect(first.cache?.enabled ?? false).toBe(false);

    message = "SECOND";
    const second = await lintProject({
      rootDir: dir,
      files: ["src/Plain.tsx"],
      noConfig: true,
      cache: true,
      customRules: makeRule(),
    });
    expect(second.diagnostics.find((d) => d.rule === "my-rule")?.message).toContain("SECOND");
  });

  it("baseline suppresses --fix/--dry-run, and --dry-run --prune-baseline never writes", async () => {
    const dir = v4Project(
      "tw-final-baseline-",
      '@import "tailwindcss";\n@theme { --color-primary: #ef4444; }\n',
    );
    mkdirSync(path.join(dir, "src"), { recursive: true });
    const file = path.join(dir, "src", "A.tsx");
    const source = 'export const A = () => <div className="px-4 py-4 p-4 p-4">A</div>;\n';
    writeFileSync(file, source);
    const suppressed = await lintProject({
      rootDir: dir,
      noConfig: true,
      cache: false,
      suppressAll: true,
    });
    expect(suppressed.baselinedCount).toBeGreaterThan(0);
    const baseline = JSON.parse(readFileSync(path.join(dir, "twlinter-baseline.json"), "utf8"));
    expect(baseline.entries.length).toBeGreaterThan(0);

    const fixed = await lintProject({
      rootDir: dir,
      noConfig: true,
      fix: true,
      cache: false,
    });
    expect(readFileSync(file, "utf8")).toBe(source);
    expect(fixed.appliedFixes ?? []).toHaveLength(0);

    const dryRun = await lintProject({
      rootDir: dir,
      noConfig: true,
      dryRun: true,
      cache: false,
      pruneBaseline: true,
    });
    expect(dryRun.pendingChanges ?? 0).toBe(0);
    expect(JSON.parse(readFileSync(path.join(dir, "twlinter-baseline.json"), "utf8"))).toEqual(
      baseline,
    );
  });

  it("marks rules that emit fixes as fixable in catalog and plugin metadata", () => {
    for (const id of ["prefer-design-tokens", "suggestCanonicalClasses"]) {
      const meta = RULE_CATALOG.find((rule) => rule.id === id);
      expect(meta?.fixable, id).toBe("code");
      expect(pluginRules[id]?.meta.fixable, id).toBe("code");
    }
  });

  it("does not treat empty FORCE_COLOR as force-color", () => {
    expect(shouldUseColor({ isTTY: false, env: { FORCE_COLOR: "" } })).toBe(false);
    expect(shouldUseColor({ isTTY: false, env: { FORCE_COLOR: "1" } })).toBe(true);
  });

  it("includes SARIF fix end coordinates when present", () => {
    const output = JSON.parse(
      renderSarif({
        matchedFiles: 1,
        scannedFiles: 1,
        elapsedMilliseconds: 1,
        diagnostics: [
          {
            file: "src/A.tsx",
            line: 2,
            column: 4,
            endLine: 2,
            endColumn: 9,
            rule: "no-raw-colors",
            severity: "warning",
            message: "raw color",
            source: "tw",
            fix: {
              range: [10, 18],
              text: "bg-brand",
              startLine: 2,
              startColumn: 4,
              endLine: 2,
              endColumn: 9,
            },
          },
        ],
        skippedRules: [],
        ranRules: [],
      }),
    );
    const region =
      output.runs[0].results[0].fixes[0].artifactChanges[0].replacements[0].deletedRegion;
    expect(region.endLine).toBe(2);
    expect(region.endColumn).toBe(9);
  });
  it("scans a positional directory path like `twlinter src`", async () => {
    const dir = v4Project("tw-final-positional-");
    mkdirSync(path.join(dir, "src"), { recursive: true });
    writeFileSync(path.join(dir, "src", "A.tsx"), 'const A = <div className="p-4 p-4" />;\n');
    const result = await lintProject({
      rootDir: dir,
      files: ["src"],
      noConfig: true,
      cache: false,
      workers: 1,
    });
    expect(result.status).toBe("warnings");
    expect(result.diagnostics.some((d) => d.file === "src/A.tsx")).toBe(true);
  });

  it("--no-timing JSON is byte-identical cold vs warm with cache enabled", async () => {
    const dir = v4Project("tw-final-determ-");
    const cacheDir = tmpDir("tw-final-cache-");
    mkdirSync(path.join(dir, "src"), { recursive: true });
    writeFileSync(path.join(dir, "src", "a.tsx"), 'const A = <div className="p-4 p-4" />;\n');
    const { renderJson } = await import("../src/reporters/json.js");
    const options = {
      rootDir: dir,
      files: ["src/a.tsx"],
      noConfig: true,
      cache: true,
      cacheDir,
      deterministic: true,
    } as const;
    const first = await lintProject(options);
    const second = await lintProject(options);
    expect(renderJson(first)).toBe(renderJson(second));
    expect(first.cache).toBeUndefined();
  });

  it("rejects --stdin combined with --changed/--staged", () => {
    expect(() => parseArgs(["--changed", "--stdin"])).toThrow(/cannot be combined/);
    expect(() => parseArgs(["--staged", "--files", "-"])).toThrow(/cannot be combined/);
  });

  it("does not relocate a stale edit onto a prepended duplicate token", async () => {
    const dir = v4Project("tw-final-merge-");
    const file = path.join(dir, "A.tsx");
    const original = 'const A = <div className="p-4">A</div>;\n';
    writeFileSync(file, original);
    const start = original.indexOf("p-4");
    const changes = await computeFixes(
      [
        {
          file: "A.tsx",
          line: 1,
          column: start + 1,
          rule: "x",
          severity: "warning",
          message: "m",
          source: "tw",
          fix: { range: [start, start + 3], text: "p-8" },
        },
      ],
      { rootDir: dir },
    );
    writeFileSync(file, `const X = <div className="p-4">X</div>;\n${original}`);
    const results = await applyFixChanges(changes, { rootDir: dir });
    expect(results[0]?.status).toBe("applied");
    expect(readFileSync(file, "utf8")).toContain('const A = <div className="p-8">A</div>;');
    expect(readFileSync(file, "utf8")).toContain('const X = <div className="p-4">X</div>;');
  });

  it("preserves a symlink when fixing the linked file", async () => {
    const dir = v4Project("tw-final-symlink-");
    mkdirSync(path.join(dir, "src"), { recursive: true });
    const target = path.join(dir, "src", "T.tsx");
    const link = path.join(dir, "src", "L.tsx");
    writeFileSync(target, 'const A = <div className="w-[350px]" />;\n');
    symlinkSync("T.tsx", link);
    await lintProject({
      rootDir: dir,
      files: ["src/L.tsx"],
      noConfig: true,
      cache: false,
      fix: true,
      workers: 1,
    });
    expect(lstatSync(link).isSymbolicLink()).toBe(true);
    expect(readFileSync(target, "utf8")).toContain("w-87.5");
  });

  it("maps SARIF fix regions from fix offsets", async () => {
    const dir = v4Project(
      "tw-final-sarif-",
      '@import "tailwindcss";\n@theme { --color-brand: #ef4444; }\n',
    );
    mkdirSync(path.join(dir, "src"), { recursive: true });
    writeFileSync(path.join(dir, "src", "A.tsx"), 'const A = <div className="bg-red-500" />;\n');
    const result = await lintProject({
      rootDir: dir,
      files: ["src/A.tsx"],
      noConfig: true,
      cache: false,
      workers: 1,
    });
    const diagnostic = result.diagnostics.find((d) => d.fix);
    expect(diagnostic?.fix?.startLine).toBeDefined();
    expect(diagnostic?.fix?.endLine).toBeDefined();
    const sarif = JSON.parse(renderSarif(result, { rootDir: dir }));
    const fix = sarif.runs[0].results.find(
      (entry: { fixes?: unknown[] }) => Array.isArray(entry.fixes) && entry.fixes.length > 0,
    );
    const region = fix.fixes[0].artifactChanges[0].replacements[0].deletedRegion;
    expect(region.startLine).toBe(diagnostic?.fix?.startLine);
    expect(region.endColumn).toBe(diagnostic?.fix?.endColumn);
  });
  it("metadata commands report invalid config errors and exit 2", () => {
    const dir = v4Project("tw-final-meta-");
    writeFileSync(
      path.join(dir, "twlinter.config.json"),
      JSON.stringify({ rules: { nope: "warn", "no-raw-colors": 123 } }),
    );
    for (const args of [
      ["--rules", "--json"],
      ["--print-config", "--json"],
    ]) {
      const result = runCli(["--root", dir, ...args, "--no-cache"]);
      expect(result.status, args.join(" ")).toBe(2);
      const payload = parseJson<{ error?: { code?: string; message?: string } }>(result.stdout);
      expect(payload.error?.code).toBe("CONFIG");
      expect(payload.error?.message).toMatch(/Unknown rule|Invalid setting/);
    }
  });

  it("reports unknown suppression warnings on warm cache hits", async () => {
    const dir = v4Project("tw-final-suppwarn-");
    const cacheDir = tmpDir("tw-final-suppwarn-cache-");
    mkdirSync(path.join(dir, "src"), { recursive: true });
    writeFileSync(
      path.join(dir, "src", "A.tsx"),
      '// twlint-disable-next-line typo-rule\nconst A = <div className="p-4 p-4" />;\n',
    );
    const options = {
      rootDir: dir,
      files: ["src/A.tsx"],
      noConfig: true,
      cache: true,
      cacheDir,
    } as const;
    const first = await lintProject(options);
    const second = await lintProject(options);
    expect(second.cache?.hits).toBeGreaterThan(0);
    expect(second.warnings).toContainEqual(expect.stringContaining('Unknown rule "typo-rule"'));
    expect(second.warnings).toEqual(first.warnings);
  });

  it("--files globs respect .gitignore like default discovery", async () => {
    const dir = v4Project("tw-final-files-ignore-");
    mkdirSync(path.join(dir, "src"), { recursive: true });
    writeFileSync(path.join(dir, ".gitignore"), "src/ignored.tsx\n");
    writeFileSync(path.join(dir, "src", "a.tsx"), 'const A = <div className="p-4 p-4" />;\n');
    writeFileSync(path.join(dir, "src", "ignored.tsx"), 'const B = <div className="p-4 p-4" />;\n');
    const result = await lintProject({
      rootDir: dir,
      files: ["src/*.tsx"],
      noConfig: true,
      cache: false,
    });
    const files = new Set(result.diagnostics.map((d) => d.file));
    expect(files.has("src/a.tsx")).toBe(true);
    expect(files.has("src/ignored.tsx")).toBe(false);
  });
  it("ignores commented-out Tailwind imports when resolving the CSS entry", async () => {
    const dir = v4Project("tw-final-css-comment-");
    rmSync(path.join(dir, "src.css"));
    writeFileSync(
      path.join(dir, "a.css"),
      '/* @import "tailwindcss"; */\n@theme { --color-fake: #111111; }\n',
    );
    writeFileSync(
      path.join(dir, "b.css"),
      '@import "tailwindcss";\n@theme { --color-real: #222222; }\n',
    );
    await expect(resolveCssEntry(dir)).resolves.toBe(path.join(dir, "b.css"));
    rmSync(path.join(dir, "b.css"));
    await expect(resolveCssEntry(dir)).rejects.toThrow(/Could not find/);
  });

  it("daemon doctor honors cssEntry/configPath and explain honors configPath", async () => {
    const dir = v4Project("tw-final-daemon-");
    rmSync(path.join(dir, "src.css"));
    mkdirSync(path.join(dir, "src"), { recursive: true });
    writeFileSync(path.join(dir, "src", "a.css"), '@import "tailwindcss";\n');
    writeFileSync(path.join(dir, "src", "b.css"), '@import "tailwindcss";\n');
    writeFileSync(
      path.join(dir, "twlinter.config.json"),
      JSON.stringify({ cssEntry: "src/a.css" }),
    );
    writeFileSync(
      path.join(dir, "alt.json"),
      JSON.stringify({ cssEntry: "src/b.css", rules: { "no-duplicate-utilities": "off" } }),
    );
    const baseDoctor = await dispatchDaemonRequest({
      method: "doctor",
      params: { rootDir: dir },
    });
    expect(baseDoctor.ok).toBe(true);
    const baseResult = baseDoctor.result as {
      ok: boolean;
      tailwind?: { entry?: string | null };
    };
    expect(baseResult.ok).toBe(true);
    expect(baseResult.tailwind?.entry).toBe(path.join(dir, "src", "a.css"));

    const altDoctor = await dispatchDaemonRequest({
      method: "doctor",
      params: { rootDir: dir, configPath: path.join(dir, "alt.json") },
    });
    expect(altDoctor.ok).toBe(true);
    expect((altDoctor.result as { tailwind?: { entry?: string | null } }).tailwind?.entry).toBe(
      path.join(dir, "src", "b.css"),
    );

    writeFileSync(
      path.join(dir, "src", "A.tsx"),
      'const A = <div className="p-4 p-4 p-[13px]" />;\n',
    );
    const lint = await dispatchDaemonRequest({
      method: "lint",
      params: {
        rootDir: dir,
        configPath: path.join(dir, "alt.json"),
        explain: true,
        cache: false,
        workers: 1,
      },
    });
    expect(lint.ok).toBe(true);
    const explain = (lint.result as { explain?: Array<{ id: string; status: string }> }).explain;
    expect(explain?.find((entry) => entry.id === "no-duplicate-utilities")?.status).toBe("off");
  });

  it("MCP returns -32600 for non-object JSON-RPC requests without crashing", () => {
    const result = runCli(["--mcp"], { input: 'null\n1\n"x"\n' });
    expect(result.status).toBe(0);
    const lines = result.stdout
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { error?: { code?: number } });
    expect(lines).toHaveLength(3);
    expect(lines.every((line) => line.error?.code === -32600)).toBe(true);
  });

  it("action runner reports error status for a failed empty SARIF run", () => {
    const dir = tmpDir("tw-final-action-");
    writeFileSync(path.join(dir, "npx"), '#!/bin/sh\ncat "$FAKE_OUT"\nexit "${FAKE_EXIT:-0}"\n', {
      mode: 0o755,
    });
    const outFile = path.join(dir, "out.json");
    writeFileSync(
      outFile,
      JSON.stringify({
        version: "2.1.0",
        runs: [{ tool: { driver: { name: "twlinter", version: "0.9.0" } }, results: [] }],
      }),
    );
    const ghOut = path.join(dir, "gh-output");
    const result = require("node:child_process").spawnSync(
      process.execPath,
      [path.resolve("scripts/action-run.mjs")],
      {
        encoding: "utf8",
        env: {
          ...process.env,
          PATH: `${dir}:${process.env.PATH ?? ""}`,
          TWLINTER_ARGS: "--format sarif",
          FAKE_OUT: outFile,
          FAKE_EXIT: "2",
          GITHUB_OUTPUT: ghOut,
          GITHUB_STEP_SUMMARY: path.join(dir, "summary"),
          RUNNER_TEMP: dir,
        },
      },
    );
    expect(result.status).toBe(2);
    expect(readFileSync(ghOut, "utf8")).toContain("status=error");
  });
  it("invalidates the persistent cache when a new CSS entry adds theme tokens", async () => {
    const dir = v4Project("tw-final-cache-css-");
    const cacheDir = tmpDir("tw-final-cache-css-dir-");
    mkdirSync(path.join(dir, "src"), { recursive: true });
    writeFileSync(path.join(dir, "src", "A.tsx"), 'const A = <div className="bg-[#123456]" />;\n');
    const options = {
      rootDir: dir,
      files: ["src/A.tsx"],
      noConfig: true,
      cache: true,
      cacheDir,
      workers: 1,
    } as const;
    const cold = await lintProject(options);
    expect(cold.diagnostics.some((d) => d.message.includes("bg-black"))).toBe(true);
    writeFileSync(
      path.join(dir, "src", "app.css"),
      '@import "tailwindcss";\n@theme { --color-brand: #123456; }\n',
    );
    const warm = await lintProject(options);
    expect(warm.diagnostics.some((d) => d.message.includes("bg-brand"))).toBe(true);
  });
  it("reclaims a stale cross-process lock before applying a fix", async () => {
    const dir = v4Project("tw-final-stalelock-");
    mkdirSync(path.join(dir, "src"), { recursive: true });
    const file = path.join(dir, "src", "A.tsx");
    writeFileSync(file, 'const A = <div className="w-[350px]" />;\n');
    const scan = await lintProject({
      rootDir: dir,
      files: ["src/A.tsx"],
      noConfig: true,
      cache: false,
      workers: 1,
    });
    const changes = await computeFixes(scan.diagnostics, { rootDir: dir });
    const lock = path.join(dir, "src", ".A.tsx.twlinter.lock");
    writeFileSync(lock, "999999:stale-token");
    const results = await applyFixChanges(changes, { rootDir: dir, lockTimeoutMs: 1000 });
    expect(results[0]?.status).toBe("applied");
    expect(readFileSync(file, "utf8")).toContain("w-87.5");
    expect(existsSync(lock)).toBe(false);
  });
});
