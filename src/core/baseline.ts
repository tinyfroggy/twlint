import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

import type { Diagnostic } from "../types.js";

export type BaselineEntry = {
  file: string;
  rule: string;
  fingerprint: string;
};

export type BaselineFile = {
  schemaVersion: 1;
  entries: BaselineEntry[];
};

function relative(rootDir: string, file: string): string {
  if (!path.isAbsolute(file)) return file.split(path.sep).join("/");
  return path.relative(rootDir, file).split(path.sep).join("/");
}

/**
 * Stable fingerprint independent of line/column numbers: file + rule +
 * message + occurrence index among identical diagnostics in that file. Moving
 * unrelated lines keeps the entry suppressed; adding a genuinely new finding
 * produces a new fingerprint.
 */
export function fingerprintDiagnostics(
  diagnostics: Diagnostic[],
  rootDir: string,
): Map<Diagnostic, BaselineEntry> {
  const result = new Map<Diagnostic, BaselineEntry>();
  const counts = new Map<string, number>();
  const sorted = [...diagnostics].sort((a, b) => {
    if (a.file !== b.file) return a.file < b.file ? -1 : 1;
    if (a.rule !== b.rule) return a.rule < b.rule ? -1 : 1;
    if (a.line !== b.line) return a.line - b.line;
    if (a.column !== b.column) return a.column - b.column;
    return a.message < b.message ? -1 : a.message > b.message ? 1 : 0;
  });
  for (const diagnostic of sorted) {
    const file = relative(rootDir, diagnostic.file);
    const base = `${file}\0${diagnostic.rule}\0${diagnostic.message}`;
    const index = counts.get(base) ?? 0;
    counts.set(base, index + 1);
    const fingerprint = createHash("sha256").update(`${base}\0${index}`).digest("hex").slice(0, 24);
    result.set(diagnostic, { file, rule: diagnostic.rule, fingerprint });
  }
  return result;
}

export function loadBaseline(filePath: string): BaselineFile | null {
  if (!existsSync(filePath)) return null;
  try {
    const parsed = JSON.parse(readFileSync(filePath, "utf8")) as Partial<BaselineFile>;
    if (!Array.isArray(parsed.entries)) return null;
    return {
      schemaVersion: 1,
      entries: parsed.entries.filter(
        (entry): entry is BaselineEntry =>
          typeof entry === "object" &&
          entry !== null &&
          typeof (entry as BaselineEntry).file === "string" &&
          typeof (entry as BaselineEntry).rule === "string" &&
          typeof (entry as BaselineEntry).fingerprint === "string",
      ),
    };
  } catch {
    return null;
  }
}

export function writeBaseline(filePath: string, entries: BaselineEntry[]): void {
  const deduped = new Map<string, BaselineEntry>();
  for (const entry of entries) {
    deduped.set(`${entry.file}\0${entry.rule}\0${entry.fingerprint}`, entry);
  }
  const sorted = [...deduped.values()].sort(
    (a, b) =>
      (a.file < b.file ? -1 : a.file > b.file ? 1 : 0) ||
      (a.rule < b.rule ? -1 : a.rule > b.rule ? 1 : 0) ||
      (a.fingerprint < b.fingerprint ? -1 : a.fingerprint > b.fingerprint ? 1 : 0),
  );
  writeFileSync(
    filePath,
    `${JSON.stringify({ schemaVersion: 1, entries: sorted }, null, 2)}\n`,
    "utf8",
  );
}

export function applyBaseline(
  diagnostics: Diagnostic[],
  rootDir: string,
  baseline: BaselineFile,
): { diagnostics: Diagnostic[]; baselinedCount: number } {
  const fingerprints = fingerprintDiagnostics(diagnostics, rootDir);
  const keys = new Set(
    baseline.entries.map((entry) => `${entry.file}\0${entry.rule}\0${entry.fingerprint}`),
  );
  const kept: Diagnostic[] = [];
  let baselinedCount = 0;
  for (const diagnostic of diagnostics) {
    const entry = fingerprints.get(diagnostic);
    if (entry && keys.has(`${entry.file}\0${entry.rule}\0${entry.fingerprint}`)) {
      baselinedCount++;
      continue;
    }
    kept.push(diagnostic);
  }
  return { diagnostics: kept, baselinedCount };
}

export function baselineEntriesFor(diagnostics: Diagnostic[], rootDir: string): BaselineEntry[] {
  return [...fingerprintDiagnostics(diagnostics, rootDir).values()];
}
