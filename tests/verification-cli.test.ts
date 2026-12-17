import { afterEach, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

import { exitCodeForResult, parseArgs } from "../src/cli.js";
import { RULE_IDS } from "../src/rules/catalog.js";
import {
  REPO_ROOT,
  createTempTracker,
  createV4Project,
  parseJson,
  runCli,
  writeProjectFile,
} from "./helpers/verification.js";
import type { LintResult } from "../src/types.js";

const tracker = createTempTracker();
const hasGit = spawnSync("git", ["--version"], { stdio: "ignore" }).status === 0;
const ESC = new RegExp(`${String.fromCharCode(27)}\\[`);

afterEach(() => {
  tracker.cleanup();
});

function baseResult(overrides: Partial<LintResult> = {}): LintResult {
  return {
    matchedFiles: 1,
    scannedFiles: 1,
    elapsedMilliseconds: 1,
    diagnostics: [],
    skippedRules: [],
    ranRules: [],
    ...overrides,
  };
}

describe("parseArgs and exitCodeForResult contract", () => {
  it("parses every new flag and value form", () => {
    expect(parseArgs(["--root", "/tmp/project"])).toMatchObject({ rootDir: "/tmp/project" });
    expect(parseArgs(["--root=/tmp/project"])).toMatchObject({ rootDir: "/tmp/project" });
    expect(parseArgs(["--files", "a.tsx,b.tsx", "--files", "c.tsx"])).toMatchObject({
      files: ["a.tsx", "b.tsx", "c.tsx"],
    });
    expect(parseArgs(["--files", "-"])).toMatchObject({ stdin: true });
    expect(parseArgs(["--stdin"])).toMatchObject({ stdin: true });
    expect(parseArgs(["--changed"])).toMatchObject({ changed: true });
    expect(parseArgs(["--staged"])).toMatchObject({ staged: true });
    expect(parseArgs(["--no-color"])).toMatchObject({ noColor: true, color: false });
    expect(parseArgs(["--color"])).toMatchObject({ color: true });
    expect(parseArgs([])).toMatchObject({ cache: true });
    expect(parseArgs(["--no-cache"])).toMatchObject({ cache: false });
    expect(parseArgs(["--cache"])).toMatchObject({ cache: true });
    expect(parseArgs(["--cache-dir", "/tmp/cache"])).toMatchObject({ cacheDir: "/tmp/cache" });
    expect(parseArgs(["--workers", "4"])).toMatchObject({ workers: 4 });
    expect(parseArgs(["--workers=2"])).toMatchObject({ workers: 2 });
    expect(parseArgs(["--baseline", "custom.json"])).toMatchObject({
      baselinePath: "custom.json",
    });
    expect(parseArgs(["--suppress-all"])).toMatchObject({ suppressAll: true });
    expect(parseArgs(["--prune-baseline"])).toMatchObject({ pruneBaseline: true });
    expect(parseArgs(["--report-baselined"])).toMatchObject({ reportBaselined: true });
    expect(parseArgs(["--no-baseline"])).toMatchObject({ noBaseline: true });
    expect(parseArgs(["--print-config"])).toMatchObject({ printConfig: true });
    expect(parseArgs(["--no-timing"])).toMatchObject({ deterministic: true });
    expect(parseArgs(["--deterministic"])).toMatchObject({ deterministic: true });
    expect(parseArgs(["--format", "sarif"])).toMatchObject({ format: "sarif" });
    expect(parseArgs(["--format=ndjson"])).toMatchObject({ format: "ndjson" });
    expect(parseArgs(["--format", "json"])).toMatchObject({ format: "json" });
    expect(parseArgs(["--explain"])).toMatchObject({ explain: true });
    expect(parseArgs(["--force"])).toMatchObject({ force: true });
    expect(parseArgs(["--rule", "cssConflict", "--rules"])).toMatchObject({
      rules: true,
      rule: "cssConflict",
    });
  });

  it("rejects invalid combinations and malformed values", () => {
    expect(() => parseArgs(["--all", "--config", "x.json"])).toThrow(/--all ignores config/);
    expect(() => parseArgs(["--all", "--no-config"])).toThrow(/cannot be combined/);
    expect(() => parseArgs(["--config", "x.json", "--no-config"])).toThrow(/cannot be combined/);
    expect(() => parseArgs(["--fix", "--dry-run"])).toThrow(/not both/);
    expect(() => parseArgs(["--no-color", "--color"])).toThrow(/not both/);
    expect(() => parseArgs(["--changed", "--staged"])).toThrow(/not both/);
    expect(() => parseArgs(["--changed", "src"])).toThrow(/cannot be combined/);
    expect(() => parseArgs(["--rules", "--doctor"])).toThrow(/Conflicting modes/);
    expect(() => parseArgs(["--fix", "--doctor"])).toThrow(/cannot be combined/);
    expect(() => parseArgs(["--rules", "--format", "sarif"])).toThrow(
      /--rules supports --format pretty or json/,
    );
    expect(() => parseArgs(["--print-config", "--format", "ndjson"])).toThrow(
      /--print-config supports/,
    );
    expect(() => parseArgs(["--doctor", "--format", "github"])).toThrow(/--doctor supports/);
    expect(() => parseArgs(["--format", "xml"])).toThrow(/Unknown format/);
    expect(() => parseArgs(["--format", ""])).toThrow(/requires a value/);
    expect(() => parseArgs(["--max-warnings", " 1"])).toThrow(/whole number/);
    expect(() => parseArgs(["--max-warnings", "0x10"])).toThrow(/whole number/);
    expect(() => parseArgs(["--max-warnings", "+1"])).toThrow(/whole number/);
    expect(() => parseArgs(["--max-warnings", "-2"])).toThrow(/whole number/);
    expect(() => parseArgs(["--max-warnings", "999999999999999999999"])).toThrow(/whole number/);
    expect(() => parseArgs(["--workers", "0"])).toThrow(/positive whole number/);
    expect(() => parseArgs(["--workers", "-1"])).toThrow(/positive whole number/);
    expect(() => parseArgs(["--workers", "2.5"])).toThrow(/positive whole number/);
    expect(() => parseArgs(["--workers"])).toThrow(/requires a value/);
    expect(() => parseArgs(["--config", "--all"])).toThrow(/requires a value/);
    expect(() => parseArgs(["--config", "--json"])).toThrow(/requires a value/);
    expect(() => parseArgs(["--format", "--json"])).toThrow(/requires a value/);
    expect(() => parseArgs(["--not-an-option"])).toThrow(/Unknown option/);
  });

  it("maps structured result status to exit codes", () => {
    expect(exitCodeForResult(baseResult({ status: "clean" }))).toBe(0);
    expect(exitCodeForResult(baseResult({ status: "error" }))).toBe(2);
    expect(exitCodeForResult(baseResult({ status: "empty" }))).toBe(2);
    expect(
      exitCodeForResult(
        baseResult({
          status: "warnings",
          failedRules: [{ id: "x", severity: "warn", message: "boom" }],
        }),
      ),
    ).toBe(2);
    expect(exitCodeForResult(baseResult({ status: "warnings", errors: ["boom"] }))).toBe(2);
    expect(exitCodeForResult(baseResult({ status: "warnings", pendingChanges: 1 }))).toBe(1);
    expect(
      exitCodeForResult(
        baseResult({
          status: "warnings",
          diagnostics: [
            {
              file: "a.tsx",
              line: 1,
              column: 1,
              rule: "no-duplicate-utilities",
              severity: "warning",
              message: "dup",
              source: "tw",
            },
          ],
        }),
      ),
    ).toBe(1);
  });
});

describe("CLI metadata, ANSI and error envelopes", () => {
  it("prints version/help/rules metadata without ANSI on a non-TTY", () => {
    const pkg = parseJson<{ version: string }>(
      readFileSync(path.join(REPO_ROOT, "package.json"), "utf8"),
    );
    const env = { NO_COLOR: undefined, FORCE_COLOR: undefined, TERM: "xterm-256color" };

    const version = runCli(["--version"], { env });
    expect(version.status).toBe(0);
    expect(version.stdout.trim()).toBe(pkg.version);
    expect(version.stdout).not.toMatch(ESC);

    const help = runCli(["--help"], { env });
    expect(help.status).toBe(0);
    expect(help.stdout).toContain("Usage: twlinter");
    expect(help.stdout).toContain("--root");
    expect(help.stdout).toContain("--baseline");
    expect(help.stdout).toContain("--no-timing");
    expect(help.stdout).not.toMatch(ESC);

    const rulesPretty = runCli(["--rules"], { env });
    expect(rulesPretty.status).toBe(0);
    expect(rulesPretty.stdout).toContain("no-raw-colors");
    expect(rulesPretty.stdout).not.toMatch(ESC);

    const rules = runCli(["--rules", "--json"], { env });
    expect(rules.status).toBe(0);
    expect(rules.stdout).not.toMatch(ESC);
    const payload = parseJson<{
      schemaVersion: number;
      toolVersion: string;
      rules: Array<Record<string, unknown>>;
    }>(rules.stdout);
    expect(payload.schemaVersion).toBe(1);
    expect(payload.toolVersion).toBe(pkg.version);
    expect(payload.rules).toHaveLength(RULE_IDS.length);
    for (const rule of payload.rules) {
      expect(rule).toEqual(
        expect.objectContaining({
          id: expect.any(String),
          description: expect.any(String),
          type: expect.any(String),
          defaultSeverity: expect.any(String),
          severity: expect.any(String),
          capability: expect.any(String),
          hasSuggestions: expect.any(Boolean),
          docsUrl: expect.stringContaining("github.com/tinyfroggy/twlint"),
        }),
      );
      expect(Array.isArray(rule.optionsSchema)).toBe(true);
      expect("fixable" in rule).toBe(true);
    }
    const rawColors = payload.rules.find((rule) => rule.id === "no-raw-colors");
    expect(rawColors).toMatchObject({
      fixable: "code",
      hasSuggestions: true,
    });
    expect(Array.isArray(rawColors?.optionsSchema)).toBe(true);
  });

  it("honors NO_COLOR/--no-color and forces color with --color", () => {
    const plain = runCli(["--rules"], {
      env: { NO_COLOR: undefined, FORCE_COLOR: undefined, TERM: "xterm-256color" },
    });
    expect(plain.stdout).not.toMatch(ESC);

    const noColorEnv = runCli(["--rules"], {
      env: { NO_COLOR: "1", FORCE_COLOR: "1" },
    });
    expect(noColorEnv.stdout).not.toMatch(ESC);

    const forcedOff = runCli(["--rules", "--no-color"], {
      env: { NO_COLOR: undefined, FORCE_COLOR: "1" },
    });
    expect(forcedOff.stdout).not.toMatch(ESC);

    const forcedOn = runCli(["--rules", "--color"], {
      env: { NO_COLOR: "1", FORCE_COLOR: undefined },
    });
    expect(forcedOn.stdout).toMatch(ESC);
  });

  it("emits structured JSON error envelopes for bad options and config", () => {
    const nonJsonLast = runCli(["--json", "--format", "xml"]);
    expect(nonJsonLast.status).toBe(2);
    expect(nonJsonLast.stdout.trim()).toBe("");
    expect(nonJsonLast.stderr).toContain("Unknown format");

    const prettyLast = runCli(["--json", "--format", "pretty", "--bogus"]);
    expect(prettyLast.status).toBe(2);
    expect(prettyLast.stdout.trim()).toBe("");
    expect(prettyLast.stderr).toContain("Unknown option");

    const badOption = runCli(["--format", "xml", "--json"]);
    expect(badOption.status).toBe(2);
    const optionEnvelope = parseJson<{
      schemaVersion: number;
      status: string;
      root: string;
      error: { code: string; message: string };
      errors: string[];
      diagnostics: unknown[];
    }>(badOption.stdout);
    expect(optionEnvelope.status).toBe("error");
    expect(optionEnvelope.schemaVersion).toBe(1);
    expect(optionEnvelope.root).toBe(REPO_ROOT);
    expect(optionEnvelope.error.code).toBe("USAGE");
    expect(optionEnvelope.error.message).toContain("Unknown format");
    expect(optionEnvelope.errors).toEqual([optionEnvelope.error.message]);
    expect(optionEnvelope.diagnostics).toEqual([]);

    const jsonLast = runCli(["--format", "pretty", "--json", "--bogus"]);
    expect(jsonLast.status).toBe(2);
    expect(parseJson<{ error: { code: string } }>(jsonLast.stdout).error.code).toBe("USAGE");

    const plainError = runCli(["--format", "xml"]);
    expect(plainError.status).toBe(2);
    expect(plainError.stdout.trim()).toBe("");
    expect(plainError.stderr).toContain("twlinter:");
    expect(plainError.stderr).toContain("Unknown format");

    const dir = createV4Project(tracker);
    writeProjectFile(dir, "twlinter.config.json", "{ not valid json");
    writeProjectFile(dir, "a.tsx", 'const A = <div className="p-4" />;\n');
    const badConfig = runCli(["--json", "--root", dir]);
    expect(badConfig.status).toBe(2);
    const configEnvelope = parseJson<{
      status: string;
      root: string;
      error: { code: string; message: string };
      errors: string[];
    }>(badConfig.stdout);
    expect(configEnvelope.status).toBe("error");
    expect(configEnvelope.root).toBe(dir);
    expect(configEnvelope.error.code).toBe("CONFIG");
    expect(configEnvelope.error.message).toContain("could not parse");
    expect(configEnvelope.errors.length).toBeGreaterThan(0);
  });

  it("rejects unsupported --rules formats with exit 2", () => {
    const result = runCli(["--rules", "--format", "sarif"]);
    expect(result.status).toBe(2);
    expect(result.stdout.trim()).toBe("");
    expect(result.stderr).toContain("--rules supports --format pretty or json");
  });
});

describe("CLI result contracts", () => {
  it("--dry-run reports pending changes and exits 1 without writing", () => {
    const dir = createV4Project(tracker);
    const file = writeProjectFile(dir, "a.tsx", 'const A = <div className="px-4 py-4" />;\n');
    const original = readFileSync(file, "utf8");

    const json = runCli(["--dry-run", "--json", "--root", dir, "--no-cache", "--workers", "1"]);
    expect(json.status).toBe(1);
    const payload = parseJson<{
      schemaVersion: number;
      status: string;
      pendingChanges: number;
      summary: Record<string, unknown>;
      changes: Array<{ file: string; diff: string }>;
      diagnostics: Array<Record<string, unknown>>;
    }>(json.stdout);
    expect(payload.schemaVersion).toBe(1);
    expect(payload.pendingChanges).toBe(1);
    expect(payload.summary.pendingChangeCount).toBe(1);
    expect(payload.changes).toHaveLength(1);
    expect(payload.changes[0]).toMatchObject({ file: "a.tsx" });
    expect(payload.changes[0]?.diff).toContain('+const A = <div className="p-4" />;');
    const fixable = payload.diagnostics.find((diag) => diag.rule === "prefer-shorthand-spacing");
    expect(fixable).toMatchObject({
      file: "a.tsx",
      applicable: true,
      fix: expect.objectContaining({ text: expect.any(String) }),
    });
    expect(readFileSync(file, "utf8")).toBe(original);

    const pretty = runCli(["--dry-run", "--root", dir, "--no-cache", "--workers", "1"]);
    expect(pretty.status).toBe(1);
    expect(pretty.stdout).toContain("would be changed");
    expect(pretty.stdout).not.toContain("No issues found");
  }, 30_000);

  it("--quiet hides warnings while disclosing hidden/total counts and exiting 1", () => {
    const dir = createV4Project(tracker);
    writeProjectFile(dir, "a.tsx", 'const A = <div className="text-red-500" />;\n');

    const json = runCli(["--quiet", "--json", "--root", dir, "--no-cache", "--workers", "1"]);
    expect(json.status).toBe(1);
    const payload = parseJson<{
      status: string;
      diagnostics: unknown[];
      summary: {
        warningCount: number;
        hiddenWarningCount?: number;
        totalWarningCount?: number;
      };
    }>(json.stdout);
    expect(payload.status).toBe("warnings");
    expect(payload.diagnostics).toEqual([]);
    expect(payload.summary.warningCount).toBe(0);
    expect(payload.summary.hiddenWarningCount).toBeGreaterThan(0);
    expect(payload.summary.totalWarningCount).toBe(payload.summary.hiddenWarningCount);

    const pretty = runCli(["--quiet", "--root", dir, "--no-cache", "--workers", "1"]);
    expect(pretty.status).toBe(1);
    expect(pretty.stdout).toContain("hidden by --quiet");
    expect(pretty.stdout).not.toContain("text-red-500");
  }, 30_000);

  it("--explain and --print-config expose structured metadata", () => {
    const dir = createV4Project(tracker);
    writeProjectFile(
      dir,
      "twlinter.config.json",
      JSON.stringify({
        rules: {
          "no-raw-colors": "error",
          "no-restricted-classes": ["warn", { deny: ["bg-red-*"] }],
        },
      }),
    );
    writeProjectFile(dir, "a.tsx", 'const A = <div className="p-4" />;\n');

    const explain = runCli(["--explain", "--json", "--root", dir, "--no-cache", "--workers", "1"]);
    const explainPayload = parseJson<{
      explain?: Array<{ id: string; status: string; reason?: string }>;
    }>(explain.stdout);
    expect(explainPayload.explain).toHaveLength(RULE_IDS.length);
    expect(explainPayload.explain?.find((entry) => entry.id === "no-raw-colors")).toMatchObject({
      id: "no-raw-colors",
      status: "ran",
    });
    expect(
      explainPayload.explain?.find((entry) => entry.id === "no-arbitrary-values"),
    ).toMatchObject({ status: "off" });

    const printed = runCli(["--print-config", "--json", "--root", dir]);
    expect(printed.status).toBe(0);
    const configPayload = parseJson<{
      schemaVersion: number;
      root: string;
      configPath: string | null;
      config: { rules?: Record<string, unknown> };
      rules: Array<Record<string, unknown>>;
      overrides: unknown[];
    }>(printed.stdout);
    expect(configPayload.schemaVersion).toBe(1);
    expect(configPayload.root).toBe(dir);
    expect(configPayload.configPath).toBe(path.join(dir, "twlinter.config.json"));
    expect(configPayload.config.rules?.["no-raw-colors"]).toBe("error");
    expect(configPayload.overrides).toEqual([]);
    expect(configPayload.rules.find((rule) => rule.id === "no-raw-colors")).toMatchObject({
      severity: "error",
      explicit: true,
    });
    expect(configPayload.rules.find((rule) => rule.id === "no-restricted-classes")).toMatchObject({
      severity: "warn",
      explicit: true,
      options: { deny: ["bg-red-*"] },
    });
  }, 30_000);

  it("--doctor exits 0 when healthy and 2 when unhealthy", () => {
    const healthy = runCli([
      "--doctor",
      "--json",
      "--root",
      path.join(REPO_ROOT, "tests", "fixtures", "tw-v4-app"),
    ]);
    expect(healthy.status).toBe(0);
    const healthyReport = parseJson<{
      ok: boolean;
      tailwind: { major: number } | null;
      designSystem: { loaded: boolean };
      files: { matchedFiles: number };
      rules: Array<{ status: string }>;
    }>(healthy.stdout);
    expect(healthyReport.ok).toBe(true);
    expect(healthyReport.tailwind?.major).toBe(4);
    expect(healthyReport.designSystem.loaded).toBe(true);
    expect(healthyReport.files.matchedFiles).toBeGreaterThan(0);

    const unhealthyDir = tracker.dir("twlinter-unhealthy-");
    const unhealthy = runCli(["--doctor", "--json", "--root", unhealthyDir]);
    expect(unhealthy.status).toBe(2);
    const unhealthyReport = parseJson<{
      ok: boolean;
      files: { matchedFiles: number };
      rules: Array<{ status: string }>;
      warnings: string[];
    }>(unhealthy.stdout);
    expect(unhealthyReport.ok).toBe(false);
    expect(unhealthyReport.files.matchedFiles).toBe(0);
    expect(unhealthyReport.rules.every((rule) => rule.status === "not-run")).toBe(true);
    expect(unhealthyReport.warnings.length).toBeGreaterThan(0);
  }, 30_000);

  it("--all enables all 27 rules including default-off rules", () => {
    const result = runCli([
      "--all",
      "--json",
      "--root",
      path.join(REPO_ROOT, "tests", "fixtures", "tw-v4-app"),
      "--no-cache",
      "--workers",
      "1",
    ]);
    expect([0, 1]).toContain(result.status);
    const payload = parseJson<{
      rules: { ran: string[]; skipped: unknown[] };
    }>(result.stdout);
    expect(payload.rules.ran).toHaveLength(RULE_IDS.length);
    expect(new Set(payload.rules.ran)).toEqual(new Set(RULE_IDS));
    expect(payload.rules.skipped).toEqual([]);
    for (const defaultOff of [
      "no-arbitrary-values",
      "prefer-logical-properties",
      "no-inline-styles",
      "no-restricted-classes",
    ]) {
      expect(payload.rules.ran).toContain(defaultOff);
    }
  }, 30_000);

  it("exits 2 for unknown config rules and for zero matched files", () => {
    const dir = createV4Project(tracker);
    writeProjectFile(dir, "twlinter.config.json", JSON.stringify({ rules: { nope: "warn" } }));
    writeProjectFile(dir, "a.tsx", 'const A = <div className="p-4 p-4" />;\n');
    const config = runCli(["--json", "--root", dir, "--no-cache", "--workers", "1"]);
    expect(config.status).toBe(2);
    const configPayload = parseJson<{
      status: string;
      warnings: string[];
      errors: string[];
    }>(config.stdout);
    expect(configPayload.status).toBe("error");
    expect(configPayload.warnings.join("\n")).toContain('Unknown rule "nope"');
    expect(configPayload.errors.join("\n")).toContain("config:");

    const emptyDir = tracker.dir("twlinter-zero-");
    const empty = runCli(["--json", "--root", emptyDir, "--no-cache", "--workers", "1"]);
    expect(empty.status).toBe(2);
    const emptyPayload = parseJson<{
      status: string;
      summary: { matchedFiles: number };
      warnings: string[];
      diagnostics: unknown[];
    }>(empty.stdout);
    expect(emptyPayload.status).toBe("empty");
    expect(emptyPayload.summary.matchedFiles).toBe(0);
    expect(emptyPayload.warnings.join("\n")).toContain("No files matched");
    expect(emptyPayload.diagnostics).toEqual([]);
  }, 30_000);

  it("baseline flags write, suppress, report, ignore and prune findings", () => {
    const dir = createV4Project(tracker);
    const sourceFile = writeProjectFile(dir, "a.tsx", 'const A = <div className="px-4 py-4" />;\n');
    const args = ["--json", "--root", dir, "--no-cache", "--workers", "1"];

    const suppressAll = runCli(["--suppress-all", ...args]);
    expect(suppressAll.status).toBe(0);
    const suppressPayload = parseJson<{
      status: string;
      diagnostics: unknown[];
      summary: { baselinedCount?: number };
      warnings: string[];
    }>(suppressAll.stdout);
    expect(suppressPayload.status).toBe("clean");
    expect(suppressPayload.diagnostics).toEqual([]);
    expect(suppressPayload.summary.baselinedCount).toBeGreaterThan(0);
    expect(suppressPayload.warnings.join("\n")).toContain("Wrote");
    const baselinePath = path.join(dir, "twlinter-baseline.json");
    expect(existsSync(baselinePath)).toBe(true);
    const baseline = parseJson<{ entries: unknown[] }>(readFileSync(baselinePath, "utf8"));
    expect(baseline.entries.length).toBeGreaterThan(0);

    const suppressed = runCli(args);
    expect(suppressed.status).toBe(0);
    const suppressedPayload = parseJson<{
      status: string;
      diagnostics: unknown[];
      summary: { baselinedCount?: number };
    }>(suppressed.stdout);
    expect(suppressedPayload.status).toBe("clean");
    expect(suppressedPayload.diagnostics).toEqual([]);
    expect(suppressedPayload.summary.baselinedCount).toBe(baseline.entries.length);

    const reported = runCli(["--report-baselined", ...args]);
    expect(reported.status).toBe(1);
    const reportedPayload = parseJson<{ diagnostics: unknown[] }>(reported.stdout);
    expect(reportedPayload.diagnostics.length).toBeGreaterThan(0);

    const ignored = runCli(["--no-baseline", ...args]);
    expect(ignored.status).toBe(1);
    const ignoredPayload = parseJson<{ diagnostics: unknown[] }>(ignored.stdout);
    expect(ignoredPayload.diagnostics.length).toBeGreaterThan(0);

    const custom = runCli(["--suppress-all", "--baseline", "custom.json", ...args]);
    expect(custom.status).toBe(0);
    expect(existsSync(path.join(dir, "custom.json"))).toBe(true);
    expect(custom.stdout).toContain("custom.json");

    writeFileSync(sourceFile, 'const A = <div className="p-4" />;\n', "utf8");
    const pruned = runCli(["--prune-baseline", "--baseline", "custom.json", ...args]);
    expect(pruned.status).toBe(0);
    const prunedPayload = parseJson<{
      status: string;
      warnings: string[];
      diagnostics: unknown[];
    }>(pruned.stdout);
    expect(prunedPayload.status).toBe("clean");
    expect(prunedPayload.diagnostics).toEqual([]);
    expect(prunedPayload.warnings.join("\n")).toContain("Pruned baseline to 0 entries");
    const customBaseline = parseJson<{ entries: unknown[] }>(
      readFileSync(path.join(dir, "custom.json"), "utf8"),
    );
    expect(customBaseline.entries).toEqual([]);
  }, 45_000);

  it("--no-timing produces deterministic JSON without elapsedMilliseconds", () => {
    const dir = createV4Project(tracker);
    writeProjectFile(dir, "a.tsx", 'const A = <div className="text-red-500" />;\n');
    const args = ["--no-timing", "--json", "--root", dir, "--no-cache", "--workers", "1"];
    const first = runCli(args);
    const second = runCli(args);
    expect(first.status).toBe(1);
    expect(first.stdout).toBe(second.stdout);
    const payload = parseJson<{ summary: Record<string, unknown> }>(first.stdout);
    expect(payload.summary).not.toHaveProperty("elapsedMilliseconds");
    expect(payload.summary.errorCount).toBe(0);
    expect(payload.summary.warningCount).toBeGreaterThan(0);
  }, 30_000);

  it.skipIf(!hasGit)(
    "--changed and --staged scan only the relevant git files",
    () => {
      const dir = createV4Project(tracker);
      writeProjectFile(dir, "clean.tsx", 'const C = <div className="p-4" />;\n');
      const changedFile = writeProjectFile(
        dir,
        "changed.tsx",
        'const C = <div className="p-4" />;\n',
      );
      const stagedFile = writeProjectFile(
        dir,
        "staged.tsx",
        'const C = <div className="p-4" />;\n',
      );

      const git = (gitArgs: string[]) => {
        const result = spawnSync("git", gitArgs, { cwd: dir, encoding: "utf8" });
        expect(result.status, `${gitArgs.join(" ")}: ${result.stderr}`).toBe(0);
      };
      git(["init", "-q"]);
      git(["config", "user.email", "verify@example.com"]);
      git(["config", "user.name", "Verify"]);
      git(["add", "-A"]);
      git(["-c", "commit.gpgsign=false", "commit", "-qm", "initial"]);

      writeFileSync(changedFile, 'const C = <div className="p-4 p-4" />;\n', "utf8");
      writeFileSync(stagedFile, 'const C = <div className="p-4 p-4" />;\n', "utf8");
      writeProjectFile(dir, "untracked.tsx", 'const U = <div className="p-4 p-4" />;\n');
      git(["add", "staged.tsx"]);

      const changed = runCli([
        "--changed",
        "--json",
        "--root",
        dir,
        "--no-cache",
        "--workers",
        "1",
      ]);
      expect(changed.status).toBe(1);
      const changedFiles = new Set(
        parseJson<{ diagnostics: Array<{ file: string }> }>(changed.stdout).diagnostics.map(
          (diagnostic) => diagnostic.file,
        ),
      );
      expect(changedFiles).toEqual(new Set(["changed.tsx", "staged.tsx", "untracked.tsx"]));

      const staged = runCli(["--staged", "--json", "--root", dir, "--no-cache", "--workers", "1"]);
      expect(staged.status).toBe(1);
      const stagedFiles = new Set(
        parseJson<{ diagnostics: Array<{ file: string }> }>(staged.stdout).diagnostics.map(
          (diagnostic) => diagnostic.file,
        ),
      );
      expect(stagedFiles).toEqual(new Set(["staged.tsx"]));
    },
    30_000,
  );

  it("supports --files, --stdin and --output-file", () => {
    const dir = createV4Project(tracker);
    writeProjectFile(dir, "a.tsx", 'const A = <div className="p-4 p-4" />;\n');
    writeProjectFile(dir, "b.tsx", 'const B = <div className="p-4 p-4" />;\n');
    const baseArgs = ["--json", "--root", dir, "--no-cache", "--workers", "1"];

    const filesOne = runCli(["--files", "a.tsx", ...baseArgs]);
    expect(filesOne.status).toBe(1);
    const onePayload = parseJson<{
      summary: { matchedFiles: number };
      diagnostics: Array<{ file: string }>;
    }>(filesOne.stdout);
    expect(onePayload.summary.matchedFiles).toBe(1);
    expect(onePayload.diagnostics.every((diagnostic) => diagnostic.file === "a.tsx")).toBe(true);

    const filesBoth = runCli(["--files", "a.tsx,b.tsx", ...baseArgs]);
    expect(filesBoth.status).toBe(1);
    const bothFiles = new Set(
      parseJson<{ diagnostics: Array<{ file: string }> }>(filesBoth.stdout).diagnostics.map(
        (diagnostic) => diagnostic.file,
      ),
    );
    expect(bothFiles).toEqual(new Set(["a.tsx", "b.tsx"]));

    const stdin = runCli(["--stdin", ...baseArgs], { input: "a.tsx\n" });
    expect(stdin.status).toBe(1);
    const stdinPayload = parseJson<{
      summary: { matchedFiles: number };
      diagnostics: Array<{ file: string }>;
    }>(stdin.stdout);
    expect(stdinPayload.summary.matchedFiles).toBe(1);
    expect(stdinPayload.diagnostics.every((diagnostic) => diagnostic.file === "a.tsx")).toBe(true);

    const outDir = tracker.dir("twlinter-out-");
    const outFile = path.join(outDir, "report.json");
    const output = runCli(["--files", "a.tsx", "--output-file", outFile, ...baseArgs]);
    expect(output.status).toBe(1);
    expect(output.stdout.trim()).toBe("");
    expect(existsSync(outFile)).toBe(true);
    const written = parseJson<{ diagnostics: Array<{ file: string }> }>(
      readFileSync(outFile, "utf8"),
    );
    expect(written.diagnostics.length).toBeGreaterThan(0);
    expect(written.diagnostics.every((diagnostic) => diagnostic.file === "a.tsx")).toBe(true);
  }, 30_000);
});
