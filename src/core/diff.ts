/** A single file's planned (or applied) changes. */
export type FixChange = {
  /** Absolute path of the changed file. */
  file: string;
  original: string;
  result: string;
};

const CONTEXT_LINES = 3;
/** Above this many DP cells the hunk is emitted as a plain replace. */
const MAX_LCS_CELLS = 1_000_000;

type SourceLine = {
  /** Line content without the trailing LF (a CR from CRLF stays in `text`). */
  text: string;
  /** Whether the line was terminated by a newline in the source text. */
  hasNewline: boolean;
};

type Op = { kind: " " | "-" | "+"; line: SourceLine };

function splitLines(text: string): SourceLine[] {
  if (text === "") return [];

  const lines: SourceLine[] = [];
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    if (text[i] !== "\n") continue;
    lines.push({ text: text.slice(start, i), hasNewline: true });
    start = i + 1;
  }
  if (start < text.length) {
    lines.push({ text: text.slice(start), hasNewline: false });
  }
  return lines;
}

function sameLine(a: SourceLine, b: SourceLine): boolean {
  return a.text === b.text && a.hasNewline === b.hasNewline;
}

function diffOps(a: SourceLine[], b: SourceLine[]): Op[] {
  if (a.length * b.length > MAX_LCS_CELLS) {
    return [
      ...a.map((line) => ({ kind: "-" as const, line })),
      ...b.map((line) => ({ kind: "+" as const, line })),
    ];
  }

  const rows = a.length + 1;
  const cols = b.length + 1;
  const table = Array.from({ length: rows }, () => new Uint32Array(cols));

  for (let i = a.length - 1; i >= 0; i--) {
    for (let j = b.length - 1; j >= 0; j--) {
      table[i][j] = sameLine(a[i], b[j])
        ? table[i + 1][j + 1] + 1
        : Math.max(table[i + 1][j], table[i][j + 1]);
    }
  }

  const ops: Op[] = [];
  let i = 0;
  let j = 0;
  while (i < a.length && j < b.length) {
    if (sameLine(a[i], b[j])) {
      ops.push({ kind: " ", line: a[i] });
      i++;
      j++;
    } else if (table[i + 1][j] >= table[i][j + 1]) {
      ops.push({ kind: "-", line: a[i] });
      i++;
    } else {
      ops.push({ kind: "+", line: b[j] });
      j++;
    }
  }
  while (i < a.length) ops.push({ kind: "-", line: a[i++] });
  while (j < b.length) ops.push({ kind: "+", line: b[j++] });

  return ops;
}

function hunkRange(startIndex: number, count: number): string {
  // Unified diff convention: an empty side starts at the line before the hunk.
  const start = count === 0 ? startIndex : startIndex + 1;
  return `${start},${count}`;
}

/**
 * A single-hunk unified diff. Changes are found by trimming the common line
 * prefix and suffix, then diffing the remaining window with `CONTEXT_LINES`
 * lines of padding. One hunk is enough for formatter-style fixes.
 */
export function unifiedDiff(
  original: string,
  result: string,
  oldLabel: string,
  newLabel: string,
): string | null {
  if (original === result) return null;

  const a = splitLines(original);
  const b = splitLines(result);

  let start = 0;
  while (start < a.length && start < b.length && sameLine(a[start], b[start])) start++;

  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && sameLine(a[endA - 1], b[endB - 1])) {
    endA--;
    endB--;
  }

  const from = Math.max(0, start - CONTEXT_LINES);
  const toA = Math.min(a.length, endA + CONTEXT_LINES);
  const toB = Math.min(b.length, endB + CONTEXT_LINES);

  const ops = diffOps(a.slice(from, toA), b.slice(from, toB));
  const oldCount = ops.filter((op) => op.kind !== "+").length;
  const newCount = ops.filter((op) => op.kind !== "-").length;

  const lines = [
    `--- ${oldLabel}`,
    `+++ ${newLabel}`,
    `@@ -${hunkRange(from, oldCount)} +${hunkRange(from, newCount)} @@`,
  ];
  for (const op of ops) {
    lines.push(`${op.kind}${op.line.text}`);
    if (!op.line.hasNewline) lines.push("\\ No newline at end of file");
  }

  return lines.join("\n");
}
