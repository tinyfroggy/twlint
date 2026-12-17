import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

import {
  REPO_ROOT,
  createTempTracker,
  createV3Project,
  createV4Project,
  writeProjectFile,
} from "./helpers/verification.js";

const tracker = createTempTracker();
const tscBin = path.join(
  REPO_ROOT,
  "node_modules",
  ".bin",
  process.platform === "win32" ? "tsc.cmd" : "tsc",
);

type CapturedReport = {
  message: string;
  line: number;
  column: number;
  fix?: { range: [number, number]; text: string };
  suggest?: Array<{ desc: string; fix: { range: [number, number]; text: string } }>;
};

type PluginRule = {
  meta: Record<string, unknown> & {
    fixable?: string;
    hasSuggestions?: boolean;
    schema?: unknown[];
  };
  create(context: unknown): { Program(): void };
};

type DelegateModule = {
  getDelegatedDiagnostics(file: string, ruleId: string): Array<Record<string, unknown>>;
  getPluginContext(file: string): {
    rootDir: string;
    tailwindVersion: 3 | 4;
    available: boolean;
    colors?: ReadonlySet<string>;
    resolveColor?: (name: string) => string | null;
  };
  resetDelegateForTesting(): void;
};

let tmpRoot = "";
let distDir = "";
let nodeModulesLink = "";
let rules: Record<string, PluginRule>;
let delegate: DelegateModule;
let savedDelegateEnv: string | undefined;

function runRule(
  ruleId: string,
  code: string,
  filename: string,
  options?: unknown,
): CapturedReport[] {
  const reports: CapturedReport[] = [];
  const rule = rules[ruleId];
  if (!rule) throw new Error(`missing plugin rule ${ruleId}`);
  const context: Record<string, unknown> = {
    sourceCode: { getText: () => code },
    filename,
    report(descriptor: {
      loc: { line: number; column: number };
      message: string;
      fix?: (fixer: unknown) => { range: [number, number]; text: string };
      suggest?: Array<{
        desc: string;
        fix: (fixer: unknown) => { range: [number, number]; text: string };
      }>;
    }) {
      const report: CapturedReport = {
        message: descriptor.message,
        line: descriptor.loc.line,
        column: descriptor.loc.column,
      };
      const fixer = {
        replaceTextRange(range: [number, number], text: string) {
          return { range, text };
        },
      };
      if (descriptor.fix) report.fix = descriptor.fix(fixer) as CapturedReport["fix"];
      if (descriptor.suggest) {
        report.suggest = descriptor.suggest.map((suggestion) => ({
          desc: suggestion.desc,
          fix: suggestion.fix(fixer) as { range: [number, number]; text: string },
        }));
      }
      reports.push(report);
    },
  };
  if (options !== undefined) context.options = [options];
  rule.create(context).Program();
  return reports;
}

beforeAll(async () => {
  tmpRoot = mkdtempSync(path.join(os.tmpdir(), "twlinter-verify-plugin-"));
  distDir = path.join(tmpRoot, "dist");
  nodeModulesLink = path.join(tmpRoot, "node_modules");
  symlinkSync(path.join(REPO_ROOT, "node_modules"), nodeModulesLink, "dir");
  writeFileSync(
    path.join(tmpRoot, "package.json"),
    readFileSync(path.join(REPO_ROOT, "package.json"), "utf8"),
    "utf8",
  );
  const build = spawnSync(tscBin, ["-p", "tsconfig.json", "--outDir", distDir], {
    cwd: REPO_ROOT,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
  if (build.status !== 0) {
    throw new Error(`tsc failed: ${build.stdout}\n${build.stderr}`);
  }
  writeFileSync(path.join(distDir, "package.json"), JSON.stringify({ type: "module" }), "utf8");
  const pluginModule = (await import(pathToFileURL(path.join(distDir, "plugin.js")).href)) as {
    rules: Record<string, PluginRule>;
  };
  rules = pluginModule.rules;
  delegate = (await import(
    pathToFileURL(path.join(distDir, "plugin", "context-delegate.js")).href
  )) as DelegateModule;
}, 60_000);

beforeEach(() => {
  savedDelegateEnv = process.env.TWLINTER_DELEGATE;
});

afterEach(() => {
  if (savedDelegateEnv === undefined) delete process.env.TWLINTER_DELEGATE;
  else process.env.TWLINTER_DELEGATE = savedDelegateEnv;
  delegate?.resetDelegateForTesting();
  tracker.cleanup();
});

afterAll(() => {
  try {
    unlinkSync(nodeModulesLink);
  } catch {
    // Already gone.
  }
  if (tmpRoot) rmSync(tmpRoot, { recursive: true, force: true });
});

describe("F-074 plugin suppression parity", () => {
  it("honors twlint-disable next-line, disable-line and block directives", () => {
    process.env.TWLINTER_DELEGATE = "0";
    const nextLineCode = [
      "// twlint-disable-next-line no-raw-colors",
      'const A = <div className="bg-pink-500" />;',
      'const B = <div className="bg-pink-500" />;',
      "",
    ].join("\n");
    const nextLine = runRule("no-raw-colors", nextLineCode, "/verify.tsx");
    expect(nextLine).toHaveLength(1);
    expect(nextLine[0]?.message).toContain("bg-pink-500");
    expect(nextLine[0]?.line).toBe(3);

    const lineCode =
      'const A = <div className="bg-pink-500" />; // twlint-disable-line no-raw-colors\n';
    expect(runRule("no-raw-colors", lineCode, "/verify.tsx")).toEqual([]);

    const blockCode = [
      "// twlint-disable no-raw-colors",
      'const A = <div className="bg-pink-500" />;',
      "// twlint-enable no-raw-colors",
      'const B = <div className="bg-pink-500" />;',
      "",
    ].join("\n");
    const block = runRule("no-raw-colors", blockCode, "/verify.tsx");
    expect(block).toHaveLength(1);
    expect(block[0]?.line).toBe(4);
  });

  it("keeps suppression scoped to the named rule", () => {
    process.env.TWLINTER_DELEGATE = "0";
    const code = [
      "// twlint-disable-next-line no-raw-colors",
      'const A = <div className="p-4 p-4 bg-pink-500" />;',
      "",
    ].join("\n");
    expect(runRule("no-raw-colors", code, "/verify.tsx")).toEqual([]);
    const duplicates = runRule("no-duplicate-utilities", code, "/verify.tsx");
    expect(duplicates).toHaveLength(1);
    expect(duplicates[0]?.message).toContain("p-4");
  });
});

describe("F-073 plugin no-raw-colors metadata and fix behavior", () => {
  it("advertises fixability and emits a context-aware attribute fix", () => {
    const meta = rules["no-raw-colors"]?.meta;
    expect(meta?.fixable).toBe("code");
    expect(meta?.hasSuggestions).toBe(true);

    process.env.TWLINTER_DELEGATE = "1";
    const dir = createV4Project(
      tracker,
      '@import "tailwindcss";\n@theme { --color-muted-foreground: #71717a; }\n',
    );
    const file = writeProjectFile(dir, "a.tsx", 'const A = <svg fill="#71717a" />;\n');
    delegate.resetDelegateForTesting();
    const context = delegate.getPluginContext(file);
    expect(context.tailwindVersion).toBe(4);
    expect(context.available).toBe(true);
    expect(context.resolveColor?.("muted-foreground")).toBe("#71717a");

    const code = 'const A = <svg fill="#71717a" />;\n';
    const reports = runRule("no-raw-colors", code, file);
    expect(reports).toHaveLength(1);
    const fix = reports[0]?.fix;
    expect(fix).toBeDefined();
    expect(code.slice(fix!.range[0], fix!.range[1])).toBe("#71717a");
    expect(fix?.text).toBe("var(--color-muted-foreground)");
  }, 30_000);
});

describe("F-033 plugin v3 context", () => {
  it("resolves v3 context and does not autofix valid v3 classes to v4 syntax", () => {
    process.env.TWLINTER_DELEGATE = "1";
    const dir = createV3Project(tracker);
    const code =
      'const A = <div className="shadow rounded bg-opacity-50 !p-4 bg-[var(--brand)] w-full h-full" />;\n';
    const file = writeProjectFile(dir, "src/a.tsx", code);
    delegate.resetDelegateForTesting();
    const context = delegate.getPluginContext(file);
    expect(context.tailwindVersion).toBe(3);
    expect(context.available).toBe(true);

    for (const ruleId of [
      "no-deprecated-classes",
      "prefer-slash-opacity",
      "enforce-important-position",
      "enforce-variable-syntax",
      "prefer-shorthand-spacing",
    ]) {
      expect(runRule(ruleId, code, file), ruleId).toEqual([]);
    }
  }, 45_000);

  it("still reports v4-only changes on a v4 project", () => {
    process.env.TWLINTER_DELEGATE = "1";
    const dir = createV4Project(tracker);
    const code = 'const A = <div className="shadow rounded" />;\n';
    const file = writeProjectFile(dir, "src/a.tsx", code);
    delegate.resetDelegateForTesting();
    const context = delegate.getPluginContext(file);
    expect(context.tailwindVersion).toBe(4);
    expect(context.available).toBe(true);
    const reports = runRule("no-deprecated-classes", code, file);
    expect(reports).toHaveLength(2);
    expect(reports.every((report) => report.fix)).toBe(true);
  }, 45_000);
});

describe("F-032 plugin delegation", () => {
  it("respects project config and reloads when the config changes", () => {
    process.env.TWLINTER_DELEGATE = "1";
    const dir = createV4Project(tracker);
    const code = 'const A = <div className="inline-flex block" />;\n';
    const file = writeProjectFile(dir, "conflict.tsx", code);
    writeProjectFile(
      dir,
      "twlinter.config.json",
      JSON.stringify({ rules: { cssConflict: "off" } }),
    );

    delegate.resetDelegateForTesting();
    expect(delegate.getDelegatedDiagnostics(file, "cssConflict")).toEqual([]);

    writeProjectFile(
      dir,
      "twlinter.config.json",
      JSON.stringify({ rules: { cssConflict: "warn" }, ignore: [] }),
    );
    const diagnostics = delegate.getDelegatedDiagnostics(file, "cssConflict");
    expect(diagnostics).toHaveLength(2);
    expect(diagnostics.every((diagnostic) => diagnostic.rule === "cssConflict")).toBe(true);
  }, 30_000);

  it("surfaces delegation failures on stderr instead of silently returning []", () => {
    process.env.TWLINTER_DELEGATE = "1";
    const dir = createV4Project(tracker);
    writeProjectFile(dir, "twlinter.config.json", "{ malformed json");
    const code = 'const A = <div className="inline-flex block" />;\n';
    const file = writeProjectFile(dir, "conflict.tsx", code);
    delegate.resetDelegateForTesting();

    const writes: string[] = [];
    const spy = vi.spyOn(process.stderr, "write").mockImplementation((chunk: unknown) => {
      writes.push(String(chunk));
      return true;
    });
    try {
      const reports = runRule("cssConflict", code, file);
      expect(reports).toEqual([]);
      const stderr = writes.join("");
      expect(stderr).toMatch(
        /twlinter: (delegated CLI failed|context rules unavailable|delegated refresh failed)/,
      );
    } finally {
      spy.mockRestore();
    }
  }, 30_000);

  it("applies project config overrides and ignores base settings per file", () => {
    process.env.TWLINTER_DELEGATE = "0";
    const dir = createV4Project(tracker);
    writeProjectFile(
      dir,
      "twlinter.config.json",
      JSON.stringify({
        overrides: [
          {
            files: ["src/**"],
            rules: {
              "no-duplicate-utilities": "off",
              "no-raw-colors": ["warn", { allow: ["bg-amber-100"] }],
            },
          },
        ],
      }),
    );
    const code = 'const A = <div className="p-4 p-4 bg-amber-100 bg-pink-500" />;\n';
    const inside = writeProjectFile(dir, "src/x.tsx", code);
    const outside = writeProjectFile(dir, "x.tsx", code);
    delegate.resetDelegateForTesting();
    expect(runRule("no-duplicate-utilities", code, inside)).toEqual([]);
    expect(runRule("no-duplicate-utilities", code, outside).length).toBeGreaterThan(0);
    const insideRaw = runRule("no-raw-colors", code, inside);
    expect(insideRaw).toHaveLength(1);
    expect(insideRaw[0]?.message).toContain("bg-pink-500");
    expect(runRule("no-raw-colors", code, outside)).toHaveLength(2);
  }, 30_000);

  it("refreshes context and delegation when a new preferred CSS entry is added", () => {
    process.env.TWLINTER_DELEGATE = "1";
    const dir = createV4Project(tracker);
    unlinkSync(path.join(dir, "app.css"));
    mkdirSync(path.join(dir, "src"), { recursive: true });
    writeProjectFile(dir, "src/old.css", '@import "tailwindcss";\n');
    const code = 'const A = <div className="bg-[#123456]" />;\n';
    const file = writeProjectFile(dir, "src/X.tsx", code);
    delegate.resetDelegateForTesting();
    expect(delegate.getDelegatedDiagnostics(file, "suggestCanonicalClasses")[0]?.message).toContain(
      "bg-black",
    );
    writeProjectFile(
      dir,
      "src/app.css",
      '@import "tailwindcss";\n@theme { --color-brand: #123456; }\n',
    );
    expect(delegate.getPluginContext(file).colors?.has("brand")).toBe(true);
    expect(delegate.getDelegatedDiagnostics(file, "suggestCanonicalClasses")[0]?.message).toContain(
      "bg-brand",
    );
  }, 30_000);

  it("retries after a transient delegated refresh failure instead of caching clean", () => {
    process.env.TWLINTER_DELEGATE = "1";
    const dir = createV4Project(tracker);
    mkdirSync(path.join(dir, "src"), { recursive: true });
    const file = writeProjectFile(
      dir,
      "src/X.tsx",
      'export function X() { return <div className="block hidden">X</div>; }\n',
    );
    const delegateUrl = pathToFileURL(path.join(distDir, "plugin", "context-delegate.js")).href;
    const script = `
import { createRequire } from "node:module";
import { writeFileSync } from "node:fs";
const require = createRequire(import.meta.url);
const cp = require("node:child_process");
const orig = cp.execFileSync;
let failNext = false;
cp.execFileSync = function(...args) {
  if (failNext) { failNext = false; const e = new Error("simulated transient EAGAIN"); e.code = "EAGAIN"; throw e; }
  return orig.apply(this, args);
};
require("node:module").syncBuiltinESMExports();
const del = await import(${JSON.stringify(delegateUrl)});
del.resetDelegateForTesting();
const file = ${JSON.stringify(file)};
const first = del.getDelegatedDiagnostics(file, "cssConflict");
writeFileSync(file, 'export function X() { return <div className="inline-flex block hidden">X</div>; }\\n');
failNext = true;
const writes = [];
const ow = process.stderr.write.bind(process.stderr);
process.stderr.write = (chunk) => { writes.push(String(chunk)); return true; };
const second = del.getDelegatedDiagnostics(file, "cssConflict");
process.stderr.write = ow;
const third = del.getDelegatedDiagnostics(file, "cssConflict");
process.stdout.write(JSON.stringify({ first: first.length, second: second.length, third: third.length, stderr: writes.join("") }));
`;
    const result = spawnSync(process.execPath, ["--input-type=module", "-e", script], {
      cwd: REPO_ROOT,
      encoding: "utf8",
      env: { ...process.env, TWLINTER_DELEGATE: "1" },
    });
    if (result.status !== 0) throw new Error(result.stderr || result.stdout);
    const payload = JSON.parse(result.stdout.trim()) as {
      first: number;
      second: number;
      third: number;
      stderr: string;
    };
    expect(payload.first).toBe(2);
    expect(payload.second).toBe(0);
    expect(payload.third).toBeGreaterThan(0);
    expect(payload.stderr).toMatch(/delegated refresh failed/);
  }, 30_000);

  it("refreshes cached delegated diagnostics when the file changes", () => {
    process.env.TWLINTER_DELEGATE = "1";
    const dir = createV4Project(tracker);
    const file = writeProjectFile(
      dir,
      "conflict.tsx",
      'const A = <div className="inline-flex block" />;\n',
    );
    delegate.resetDelegateForTesting();
    expect(delegate.getDelegatedDiagnostics(file, "cssConflict")).toHaveLength(2);

    writeFileSync(file, 'const A = <div className="p-2" />;\n', "utf8");
    expect(delegate.getDelegatedDiagnostics(file, "cssConflict")).toEqual([]);

    writeFileSync(file, 'const A = <div className="inline-flex block p-4" />;\n', "utf8");
    expect(delegate.getDelegatedDiagnostics(file, "cssConflict")).toHaveLength(2);
  }, 30_000);
});
