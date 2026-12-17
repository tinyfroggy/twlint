import path from "node:path";

import { unifiedDiff } from "../core/diff.js";

import type { Diagnostic, LintResult } from "../types.js";

export type AgentReportOptions = { rootDir?: string };

function relative(file: string, rootDir: string): string {
  if (!path.isAbsolute(file)) return file.split(path.sep).join("/");
  return path.relative(rootDir, file).split(path.sep).join("/");
}

type AgentEntry = {
  file: string;
  line: number;
  column: number;
  endLine?: number;
  endColumn?: number;
  severity: "error" | "warning";
  applicable: boolean;
  edits: Array<{ range: [number, number]; text: string }>;
  issues: Array<{
    rule: string;
    message: string;
    fix?: { range: [number, number]; text: string };
    suggestions?: string[];
  }>;
};

/**
 * Agent-oriented compact report: one entry per class site/range instead of one
 * per rule, with all categories/messages and a deduplicated list of safe
 * edits. Cuts token usage for multi-rule sites and avoids duplicate fixes.
 */
export function renderAgent(result: LintResult, options: AgentReportOptions = {}): string {
  const rootDir = options.rootDir ?? result.rootDir ?? process.cwd();
  const errors = result.diagnostics.filter((d) => d.severity === "error").length;
  const bySite = new Map<string, AgentEntry>();

  for (const diagnostic of result.diagnostics) {
    const file = relative(diagnostic.file, rootDir);
    const key = `${file}\0${diagnostic.line}\0${diagnostic.column}`;
    let entry = bySite.get(key);
    if (!entry) {
      entry = {
        file,
        line: diagnostic.line,
        column: diagnostic.column,
        severity: diagnostic.severity,
        applicable: false,
        edits: [],
        issues: [],
      };
      bySite.set(key, entry);
    }
    if (diagnostic.endLine !== undefined) entry.endLine = diagnostic.endLine;
    if (diagnostic.endColumn !== undefined) entry.endColumn = diagnostic.endColumn;
    if (diagnostic.severity === "error") entry.severity = "error";
    if (
      !entry.issues.some(
        (issue) => issue.rule === diagnostic.rule && issue.message === diagnostic.message,
      )
    ) {
      entry.issues.push({
        rule: diagnostic.rule,
        message: diagnostic.message,
        ...(diagnostic.fix
          ? { fix: { range: diagnostic.fix.range, text: diagnostic.fix.text } }
          : {}),
        ...(diagnostic.suggestions ? { suggestions: diagnostic.suggestions } : {}),
      });
    }
    if (diagnostic.fix) {
      const edit = diagnostic.fix;
      if (
        !entry.edits.some(
          (e) =>
            e.range[0] === edit.range[0] && e.range[1] === edit.range[1] && e.text === edit.text,
        )
      ) {
        entry.edits.push({ range: edit.range, text: edit.text });
      }
      entry.applicable = true;
    }
  }

  const entries = [...bySite.values()].sort((a, b) => {
    if (a.file !== b.file) return a.file < b.file ? -1 : 1;
    if (a.line !== b.line) return a.line - b.line;
    return a.column - b.column;
  });

  const payload = {
    schemaVersion: result.schemaVersion ?? 1,
    ...(result.toolVersion ? { toolVersion: result.toolVersion } : {}),
    root: rootDir,
    status: result.status ?? (result.diagnostics.length > 0 ? "warnings" : "clean"),
    summary: {
      matchedFiles: result.matchedFiles,
      scannedFiles: result.scannedFiles,
      errorCount: errors,
      warningCount: result.diagnostics.length - errors,
      siteCount: entries.length,
      applicableSites: entries.filter((entry) => entry.applicable).length,
      ...(result.skippedFiles?.length ? { skippedFileCount: result.skippedFiles.length } : {}),
      ...(result.suppressedCount !== undefined ? { suppressedCount: result.suppressedCount } : {}),
      ...(result.baselinedCount ? { baselinedCount: result.baselinedCount } : {}),
      ...(result.pendingChanges ? { pendingChangeCount: result.pendingChanges } : {}),
    },
    ...(result.warnings?.length ? { warnings: result.warnings } : {}),
    ...(result.errors?.length ? { errors: result.errors } : {}),
    ...(result.skippedFiles?.length
      ? {
          skippedFiles: result.skippedFiles.map((entry) => ({
            ...entry,
            file: relative(entry.file, rootDir),
          })),
        }
      : {}),
    entries,
    ...(result.changes?.length
      ? {
          changes: result.changes.map((change) => ({
            file: relative(change.file, rootDir),
            diff: unifiedDiff(
              change.original,
              change.result,
              `a/${relative(change.file, rootDir)}`,
              `b/${relative(change.file, rootDir)}`,
            ),
          })),
        }
      : {}),
  } as Record<string, unknown>;

  void (undefined as Diagnostic | undefined);
  return JSON.stringify(payload);
}
