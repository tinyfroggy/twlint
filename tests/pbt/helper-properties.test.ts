import { describe, it, expect } from "vitest";

import { unifiedDiff } from "../../src/core/diff.js";
import { createSuppressionMatcher, inspectSuppressions } from "../../src/core/suppressions.js";
import {
  isValidCssColor,
  isValidTailwindColorValue,
  parseColor,
} from "../../src/custom-rules/color-values.js";

type Line = { text: string; hasNewline: boolean };

function splitLines(text: string): Line[] {
  if (text === "") return [];
  const lines: Line[] = [];
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    if (text[i] !== "\n") continue;
    lines.push({ text: text.slice(start, i), hasNewline: true });
    start = i + 1;
  }
  if (start < text.length) lines.push({ text: text.slice(start), hasNewline: false });
  return lines;
}

function joinLines(lines: Line[]): string {
  return lines.map((line) => `${line.text}${line.hasNewline ? "\n" : ""}`).join("");
}

type ParsedOp = Line & { kind: " " | "-" | "+" };

function parseDiff(diff: string): {
  oldStart: number;
  oldCount: number;
  newStart: number;
  newCount: number;
  ops: ParsedOp[];
} {
  const lines = diff.split("\n");
  expect(lines[0]).toMatch(/^--- /);
  expect(lines[1]).toMatch(/^\+\+\+ /);
  const header = /^@@ -(\d+),(\d+) \+(\d+),(\d+) @@$/.exec(lines[2]);
  expect(header).not.toBeNull();
  const [, oldStart, oldCount, newStart, newCount] = header!;

  const ops: ParsedOp[] = [];
  for (let i = 3; i < lines.length; i++) {
    const line = lines[i];
    if (line === "\\ No newline at end of file") {
      expect(ops.length).toBeGreaterThan(0);
      ops[ops.length - 1].hasNewline = false;
      continue;
    }
    const kind = line[0] as " " | "-" | "+";
    expect(kind === " " || kind === "-" || kind === "+").toBe(true);
    ops.push({ kind, text: line.slice(1), hasNewline: true });
  }

  const countedOld = ops.filter((op) => op.kind !== "+").length;
  const countedNew = ops.filter((op) => op.kind !== "-").length;
  expect(countedOld).toBe(Number(oldCount));
  expect(countedNew).toBe(Number(newCount));

  return {
    oldStart: Number(oldStart),
    oldCount: Number(oldCount),
    newStart: Number(newStart),
    newCount: Number(newCount),
    ops,
  };
}

function applyDiff(original: string, diff: string): string {
  const parsed = parseDiff(diff);
  const originalLines = splitLines(original);
  const oldStartIndex = parsed.oldCount === 0 ? parsed.oldStart : parsed.oldStart - 1;
  const oldChunk = parsed.ops
    .filter((op) => op.kind !== "+")
    .map(({ text, hasNewline }) => ({ text, hasNewline }));
  const newChunk = parsed.ops
    .filter((op) => op.kind !== "-")
    .map(({ text, hasNewline }) => ({ text, hasNewline }));

  expect(originalLines.slice(oldStartIndex, oldStartIndex + parsed.oldCount)).toEqual(oldChunk);
  return joinLines([
    ...originalLines.slice(0, oldStartIndex),
    ...newChunk,
    ...originalLines.slice(oldStartIndex + parsed.oldCount),
  ]);
}

function lcg(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return state / 0x1_0000_0000;
  };
}

function randomText(next: () => number): string {
  const lineCount = Math.floor(next() * 7);
  if (lineCount === 0) return "";
  const pool = ["", "a", "b", "a b", " c", "d"];
  const lines: Line[] = [];
  for (let i = 0; i < lineCount; i++) {
    const text = pool[Math.floor(next() * pool.length)];
    const crlf = next() < 0.5;
    const isLast = i === lineCount - 1;
    const hasNewline = !isLast || next() < 0.6;
    lines.push({
      text: hasNewline && crlf ? (text.endsWith("\r") ? text : `${text}\r`) : text,
      hasNewline,
    });
  }
  return joinLines(lines);
}

describe("unifiedDiff properties", () => {
  it("emits hunks that apply back to the result across EOF, empty, and CRLF cases", () => {
    const next = lcg(0xc0ffee);
    for (let i = 0; i < 250; i++) {
      const original = randomText(next);
      const result = next() < 0.25 ? randomText(next) : mutateText(original, next);
      const diff = unifiedDiff(original, result, "a/x", "b/x");
      if (original === result) {
        expect(diff).toBeNull();
        continue;
      }
      expect(diff).not.toBeNull();
      expect(applyDiff(original, diff!)).toBe(result);
    }
  });

  it("round-trips every pair of short LF documents", () => {
    const docs = ["", "a", "a\n", "b", "b\n", "a\nb", "a\nb\n", "a\n\nb\n", "\n", "\n\n"];
    for (const original of docs) {
      for (const result of docs) {
        const diff = unifiedDiff(original, result, "a/x", "b/x");
        if (original === result) {
          expect(diff).toBeNull();
        } else {
          expect(diff).not.toBeNull();
          expect(applyDiff(original, diff!)).toBe(result);
        }
      }
    }
  });
});

function mutateText(original: string, next: () => number): string {
  const lines = splitLines(original);
  if (lines.length === 0) return randomText(next);
  const index = Math.floor(next() * lines.length);
  const roll = next();
  if (roll < 0.4) {
    lines[index] = { ...lines[index], text: `${lines[index].text}x` };
  } else if (roll < 0.7) {
    lines.splice(index, 1);
  } else {
    lines.splice(index, 0, { text: "new", hasNewline: true });
  }
  if (next() < 0.3 && lines.length > 0) {
    lines[lines.length - 1].hasNewline = !lines[lines.length - 1].hasNewline;
  }
  return joinLines(lines);
}

describe("color parser properties", () => {
  const prototypeKeys = [
    "constructor",
    "__proto__",
    "prototype",
    "toString",
    "valueOf",
    "hasOwnProperty",
    "isPrototypeOf",
    "propertyIsEnumerable",
    "__defineGetter__",
    "then",
  ];

  it("never throws on arbitrary inputs and keeps validation helpers consistent", () => {
    const alphabet = [
      "a",
      "b",
      "f",
      "0",
      "9",
      "#",
      "(",
      ")",
      ",",
      " ",
      "_",
      "/",
      ".",
      "%",
      "rgb",
      "hsl",
      "oklch",
      "color",
      "srgb",
      "var",
      "red",
    ];
    const next = lcg(0xbadc0de);

    const inputs = [...prototypeKeys];
    for (let i = 0; i < 300; i++) {
      const length = Math.floor(next() * 16);
      let value = "";
      for (let j = 0; j < length; j++) {
        value += alphabet[Math.floor(next() * alphabet.length)];
      }
      inputs.push(value);
    }

    for (const input of inputs) {
      expect(() => parseColor(input)).not.toThrow();
      const parsed = parseColor(input);
      expect(isValidCssColor(input)).toBe(parsed !== null);
      expect(() => isValidTailwindColorValue(input)).not.toThrow();
      if ((parsed as unknown) === null) {
        expect(isValidCssColor(input)).toBe(false);
      }
    }
  });

  it("parses valid hex lengths and rejects all other lengths", () => {
    for (let length = 0; length <= 10; length++) {
      const hex = `#${"a".repeat(length)}`;
      const parsed = parseColor(hex);
      if (length === 3 || length === 4 || length === 6 || length === 8) {
        expect(parsed).not.toBeNull();
      } else {
        expect(parsed).toBeNull();
      }
    }
  });
});

describe("suppression scanner properties", () => {
  it("does not recognize directives wrapped in string literals", () => {
    const directives = [
      "twlint-disable no-raw-colors",
      "twlint-enable no-raw-colors",
      "twlint-disable-next-line no-raw-colors",
      "twlint-disable-line no-raw-colors",
    ];
    for (const directive of directives) {
      for (const quoted of [
        `"${directive}"`,
        `'${directive}'`,
        `\`${directive}\``,
        `<div title="${directive}" />`,
      ]) {
        expect(inspectSuppressions(quoted).directives).toEqual([]);
        expect(createSuppressionMatcher(quoted)(2, "no-raw-colors")).toBe(false);
      }
    }
  });

  it("never throws on arbitrary text", () => {
    const next = lcg(0x5eed);
    const alphabet = ["/", "*", "<", ">", "!", "-", "{", "}", "#", "'", '"', "`", "\n", "a", " "];
    for (let i = 0; i < 200; i++) {
      let text = "";
      const length = Math.floor(next() * 60);
      for (let j = 0; j < length; j++) {
        text += alphabet[Math.floor(next() * alphabet.length)];
      }
      expect(() => inspectSuppressions(text)).not.toThrow();
      expect(() => createSuppressionMatcher(text)).not.toThrow();
    }
  });
});
