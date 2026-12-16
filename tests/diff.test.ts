import { describe, it, expect, afterEach } from "vitest";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { applyFixes, computeFixes } from "../src/core/apply-fixes.js";
import { unifiedDiff } from "../src/core/diff.js";
import type { Diagnostic } from "../src/types.js";

const dirs: string[] = [];

function tempFile(content: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "twlinter-diff-"));
  dirs.push(dir);
  const file = path.join(dir, "sample.tsx");
  writeFileSync(file, content);
  return file;
}

function diagnostic(file: string, start: number, end: number, text: string): Diagnostic {
  return {
    file,
    line: 1,
    column: start + 1,
    rule: "no-raw-colors",
    severity: "warning",
    message: "",
    source: "tw",
    fix: { range: [start, end], text },
  };
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("computeFixes", () => {
  it("returns the changed contents without writing the file", async () => {
    const file = tempFile("a bg-red-500 b");
    const changes = await computeFixes([diagnostic(file, 2, 12, "bg-primary")]);

    expect(changes).toHaveLength(1);
    expect(changes[0].original).toBe("a bg-red-500 b");
    expect(changes[0].result).toBe("a bg-primary b");
    expect(readFileSync(file, "utf8")).toBe("a bg-red-500 b");
  });

  it("omits files whose fixes produce no change", async () => {
    const file = tempFile("a bg-red-500 b");
    expect(await computeFixes([diagnostic(file, 2, 12, "bg-red-500")])).toEqual([]);
  });

  it("still lets applyFixes write the result", async () => {
    const file = tempFile("a bg-red-500 b");
    expect(await applyFixes([diagnostic(file, 2, 12, "bg-primary")])).toBe(1);
    expect(readFileSync(file, "utf8")).toBe("a bg-primary b");
  });
});

describe("unifiedDiff", () => {
  it("returns null when nothing changed", () => {
    expect(unifiedDiff("a\nb", "a\nb", "a/x", "b/x")).toBeNull();
  });

  it("prints headers and a hunk for a one-line change", () => {
    const diff = unifiedDiff("one\ntwo\nthree", "one\nTWO\nthree", "a/x.ts", "b/x.ts");

    expect(diff).toBe(
      [
        "--- a/x.ts",
        "+++ b/x.ts",
        "@@ -1,3 +1,3 @@",
        " one",
        "-two",
        "+TWO",
        " three",
        "\\ No newline at end of file",
      ].join("\n"),
    );
  });

  it("trims far-away unchanged lines", () => {
    const original = Array.from({ length: 20 }, (_, i) => `line ${i}`).join("\n");
    const changed = original.replace("line 10", "line ten");
    const diff = unifiedDiff(original, changed, "a/x", "b/x");

    expect(diff).toContain("-line 10");
    expect(diff).toContain("+line ten");
    expect(diff).toContain(" line 7");
    expect(diff).toContain(" line 13");
    expect(diff).not.toContain("line 0");
    expect(diff).not.toContain("line 19");
  });

  it("does not count a trailing newline as an extra line", () => {
    expect(unifiedDiff("a\n", "b\n", "a/x", "b/x")).toBe(
      ["--- a/x", "+++ b/x", "@@ -1,1 +1,1 @@", "-a", "+b"].join("\n"),
    );
  });

  it("emits correct headers for empty to content and content to empty", () => {
    expect(unifiedDiff("", "a\nb\n", "a/x", "b/x")).toBe(
      ["--- a/x", "+++ b/x", "@@ -0,0 +1,2 @@", "+a", "+b"].join("\n"),
    );
    expect(unifiedDiff("a\nb", "", "a/x", "b/x")).toBe(
      ["--- a/x", "+++ b/x", "@@ -1,2 +0,0 @@", "-a", "-b", "\\ No newline at end of file"].join(
        "\n",
      ),
    );
    expect(unifiedDiff("", "", "a/x", "b/x")).toBeNull();
  });

  it("marks lines without a final newline", () => {
    expect(unifiedDiff("a", "b", "a/x", "b/x")).toBe(
      [
        "--- a/x",
        "+++ b/x",
        "@@ -1,1 +1,1 @@",
        "-a",
        "\\ No newline at end of file",
        "+b",
        "\\ No newline at end of file",
      ].join("\n"),
    );
    expect(unifiedDiff("a", "a\n", "a/x", "b/x")).toBe(
      ["--- a/x", "+++ b/x", "@@ -1,1 +1,1 @@", "-a", "\\ No newline at end of file", "+a"].join(
        "\n",
      ),
    );
  });

  it("preserves CR bytes when diffing CRLF files", () => {
    expect(unifiedDiff("a\r\nb\r\n", "a\r\nB\r\n", "a/x", "b/x")).toBe(
      ["--- a/x", "+++ b/x", "@@ -1,2 +1,2 @@", " a\r", "-b\r", "+B\r"].join("\n"),
    );
  });

  it("does not add phantom trailing context for an empty final line", () => {
    expect(unifiedDiff("a\n\n", "b\n\n", "a/x", "b/x")).toBe(
      ["--- a/x", "+++ b/x", "@@ -1,2 +1,2 @@", "-a", "+b", " "].join("\n"),
    );
  });
});
