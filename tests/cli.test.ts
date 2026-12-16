import { describe, it, expect } from "vitest";

import { exitCodeFor, exitCodeForResult, parseArgs, visibleDiagnostics } from "../src/cli.js";
import type { Diagnostic, LintResult } from "../src/types.js";

function diagnostic(severity: "error" | "warning"): Diagnostic {
  return {
    file: "src/app.tsx",
    line: 1,
    column: 1,
    rule: "no-raw-colors",
    severity,
    message: "",
    source: "tw",
  };
}

function result(diagnostics: Diagnostic[]): LintResult {
  return {
    matchedFiles: 1,
    scannedFiles: 1,
    elapsedMilliseconds: 1,
    diagnostics,
    skippedRules: [],
    ranRules: [],
  };
}

describe("parseArgs", () => {
  it("defaults to a pretty, non-fixing run", () => {
    expect(parseArgs([])).toMatchObject({
      fix: false,
      dryRun: false,
      quiet: false,
      format: "pretty",
    });
  });

  it("accepts the dry-run aliases", () => {
    expect(parseArgs(["--dry-run"])).toMatchObject({ dryRun: true });
    expect(parseArgs(["--diff"])).toMatchObject({ dryRun: true });
  });

  it("keeps --json as a format alias", () => {
    expect(parseArgs(["--json"])).toMatchObject({ format: "json" });
    expect(parseArgs(["--format", "github"])).toMatchObject({ format: "github" });
  });

  it("parses --max-warnings, including -1", () => {
    expect(parseArgs(["--max-warnings", "0"])).toMatchObject({ maxWarnings: 0 });
    expect(parseArgs(["--max-warnings", "-1"])).toMatchObject({ maxWarnings: -1 });
  });

  it("rejects bad values", () => {
    expect(() => parseArgs(["--format", "xml"])).toThrow(/Unknown format/);
    expect(() => parseArgs(["--max-warnings", "many"])).toThrow(/whole number/);
    expect(() => parseArgs(["--max-warnings"])).toThrow(/requires a value/);
    expect(() => parseArgs(["--nope"])).toThrow(/Unknown option/);
  });

  it("rejects --fix with --dry-run", () => {
    expect(() => parseArgs(["--fix", "--dry-run"])).toThrow(/not both/);
  });

  it("handles help and version", () => {
    expect(parseArgs(["--help"])).toBe("help");
    expect(parseArgs(["-v"])).toBe("version");
  });
});

describe("exitCodeFor", () => {
  it("fails on errors and, by default, on warnings", () => {
    expect(exitCodeFor([diagnostic("error")])).toBe(1);
    expect(exitCodeFor([diagnostic("warning")])).toBe(1);
    expect(exitCodeFor([])).toBe(0);
  });

  it("uses the warning threshold when --max-warnings is set", () => {
    expect(exitCodeFor([diagnostic("warning")], 1)).toBe(0);
    expect(exitCodeFor([diagnostic("warning"), diagnostic("warning")], 1)).toBe(1);
    expect(exitCodeFor([diagnostic("warning"), diagnostic("warning")], -1)).toBe(0);
    expect(exitCodeFor([diagnostic("error")], -1)).toBe(1);
  });
});

describe("exitCodeForResult", () => {
  it("counts warnings that --quiet hides", () => {
    const hidden = result([diagnostic("warning"), diagnostic("warning")]);
    expect(exitCodeForResult(hidden)).toBe(1);
    expect(exitCodeForResult(hidden, 1)).toBe(1);
    expect(exitCodeForResult(hidden, 2)).toBe(0);
  });

  it("still fails on errors with an unlimited threshold", () => {
    expect(exitCodeForResult(result([diagnostic("error")]), -1)).toBe(1);
  });
});

describe("visibleDiagnostics", () => {
  it("hides warnings when quiet", () => {
    const diagnostics = [diagnostic("error"), diagnostic("warning")];
    expect(visibleDiagnostics(result(diagnostics), true)).toEqual([diagnostics[0]]);
    expect(visibleDiagnostics(result(diagnostics), false)).toEqual(diagnostics);
  });
});
