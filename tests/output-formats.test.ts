import { describe, it, expect } from "vitest";
import path from "node:path";

import { renderJson } from "../src/reporters/json.js";
import { renderGithub } from "../src/reporters/github.js";
import { renderDiff } from "../src/reporters/diff.js";
import type { LintResult, Diagnostic } from "../src/types.js";

function makeDiagnostic(overrides: Partial<Diagnostic> = {}): Diagnostic {
  return {
    file: "src/app.tsx",
    line: 5,
    column: 10,
    rule: "suggestCanonicalClasses",
    severity: "warning",
    message: 'Replace "flex-1" with "grow"',
    source: "tw",
    ...overrides,
  };
}

function makeResult(diagnostics: Diagnostic[] = []): LintResult {
  return {
    matchedFiles: 10,
    scannedFiles: 8,
    elapsedMilliseconds: 123,
    diagnostics,
    skippedRules: [],
    ranRules: [],
  };
}

describe("renderJson", () => {
  it("emits valid, pretty-printed JSON", () => {
    const output = renderJson(makeResult([makeDiagnostic()]));
    expect(() => JSON.parse(output)).not.toThrow();
    expect(output).toContain("\n  "); // 2-space indentation
  });

  it("includes a summary with counts", () => {
    const output = JSON.parse(renderJson(makeResult([makeDiagnostic(), makeDiagnostic()])));
    expect(output.summary).toEqual({
      matchedFiles: 10,
      scannedFiles: 8,
      elapsedMilliseconds: 123,
      errorCount: 0,
      warningCount: 2,
    });
  });

  it("maps each diagnostic into the diagnostics array", () => {
    const output = JSON.parse(renderJson(makeResult([makeDiagnostic()])));
    expect(output.diagnostics).toHaveLength(1);
    expect(output.diagnostics[0]).toMatchObject({
      file: "src/app.tsx",
      line: 5,
      column: 10,
      severity: "warning",
      rule: "suggestCanonicalClasses",
      source: "tw",
    });
  });

  it("includes planned changes for a dry run", () => {
    const output = JSON.parse(
      renderJson({
        ...makeResult(),
        changes: [{ file: "/tmp/app.tsx", original: "a", result: "b" }],
      }),
    );

    expect(output.changes).toHaveLength(1);
    expect(output.changes[0].file).toBe(path.relative(process.cwd(), "/tmp/app.tsx"));
    expect(output.changes[0].diff).toContain("+b");
  });
});

describe("renderGithub", () => {
  it("emits one annotation per diagnostic", () => {
    const output = renderGithub(makeResult([makeDiagnostic(), makeDiagnostic({ line: 9 })]));
    const lines = output.split("\n");

    expect(lines).toHaveLength(2);
    expect(lines[0]).toContain(
      "::warning file=src/app.tsx,line=5,col=10,title=suggestCanonicalClasses::",
    );
  });

  it("uses the error level for errors", () => {
    const output = renderGithub(makeResult([makeDiagnostic({ severity: "error" })]));
    expect(output.startsWith("::error ")).toBe(true);
  });

  it("escapes workflow-command metacharacters", () => {
    const output = renderGithub(makeResult([makeDiagnostic({ message: "100%\nnew, line: done" })]));
    expect(output).toContain("100%25%0Anew, line: done");
    expect(output.split("\n")).toHaveLength(1);
  });
});

describe("renderDiff", () => {
  it("labels changes relative to the working directory", () => {
    const cwd = process.cwd();
    const output = renderDiff([{ file: `${cwd}/src/app.tsx`, original: "a", result: "b" }]);

    expect(output).toContain("--- a/src/app.tsx");
    expect(output).toContain("+++ b/src/app.tsx");
  });
});
