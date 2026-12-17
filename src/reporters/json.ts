import path from "node:path";

import { unifiedDiff } from "../core/diff.js";
import { RESULT_SCHEMA_VERSION } from "../types.js";

import type { Diagnostic, LintResult } from "../types.js";

export type JsonReportOptions = {
  rootDir?: string;
};

function relative(file: string, rootDir: string): string {
  if (!path.isAbsolute(file)) return file.split(path.sep).join("/");
  return path.relative(rootDir, file).split(path.sep).join("/");
}

export function renderJson(result: LintResult, options: JsonReportOptions = {}): string {
  const rootDir = options.rootDir ?? result.rootDir ?? process.cwd();
  const errors = result.diagnostics.filter((d) => d.severity === "error").length;
  const warnings = result.diagnostics.length - errors;
  const pendingChanges = result.pendingChanges ?? result.changes?.length ?? 0;

  const payload = {
    schemaVersion: result.schemaVersion ?? RESULT_SCHEMA_VERSION,
    ...(result.toolVersion ? { toolVersion: result.toolVersion } : {}),
    root: rootDir,
    status:
      result.status ??
      (errors > 0 ? "findings" : result.diagnostics.length > 0 ? "warnings" : "clean"),
    summary: {
      matchedFiles: result.matchedFiles,
      scannedFiles: result.scannedFiles,
      ...(result.deterministic ? {} : { elapsedMilliseconds: result.elapsedMilliseconds }),
      errorCount: errors,
      warningCount: warnings,
      ...(result.hiddenWarnings ? { hiddenWarningCount: result.hiddenWarnings } : {}),
      ...(result.totalWarnings !== undefined ? { totalWarningCount: result.totalWarnings } : {}),
      ...(result.suppressedCount !== undefined ? { suppressedCount: result.suppressedCount } : {}),
      ...(result.baselinedCount ? { baselinedCount: result.baselinedCount } : {}),
      ...(result.skippedFiles?.length ? { skippedFileCount: result.skippedFiles.length } : {}),
      ...(result.failedRules?.length ? { failedRuleCount: result.failedRules.length } : {}),
      ...(pendingChanges > 0 ? { pendingChangeCount: pendingChanges } : {}),
    },
    rules: {
      ran: result.ranRules ?? [],
      skipped: result.skippedRules ?? [],
      ...(result.failedRules?.length ? { failed: result.failedRules } : {}),
    },
    ...(result.changes && result.changes.length > 0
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
    ...(result.pendingChanges !== undefined ? { pendingChanges: result.pendingChanges } : {}),
    ...(result.appliedFixes?.length
      ? {
          appliedFixes: result.appliedFixes.map((entry) => ({
            ...entry,
            file: relative(entry.file, rootDir),
          })),
        }
      : {}),
    ...(result.skippedFiles?.length
      ? {
          skippedFiles: result.skippedFiles.map((entry) => ({
            ...entry,
            file: relative(entry.file, rootDir),
          })),
        }
      : {}),
    ...(result.warnings?.length ? { warnings: result.warnings } : {}),
    ...(result.errors?.length ? { errors: result.errors } : {}),
    ...(result.cache && !result.deterministic ? { cache: result.cache } : {}),
    ...(result.files ? { files: result.files } : {}),
    ...(result.explain ? { explain: result.explain } : {}),
    diagnostics: result.diagnostics.map((d: Diagnostic) => ({
      file: relative(d.file, rootDir),
      line: d.line,
      column: d.column,
      ...(d.endLine !== undefined ? { endLine: d.endLine } : {}),
      ...(d.endColumn !== undefined ? { endColumn: d.endColumn } : {}),
      severity: d.severity,
      rule: d.rule,
      message: d.message,
      source: d.source,
      ...(d.fix ? { fix: { range: d.fix.range, text: d.fix.text } } : {}),
      ...(d.edits ? { edits: d.edits } : {}),
      ...(d.applicable !== undefined ? { applicable: d.applicable } : {}),
      ...(d.suggestions ? { suggestions: d.suggestions } : {}),
      ...(d.data ? { data: d.data } : {}),
    })),
  };

  return JSON.stringify(payload, null, 2);
}

export function renderJsonError(
  error: { code?: string; message: string },
  options: { rootDir?: string; toolVersion?: string; status?: string } = {},
): string {
  return JSON.stringify(
    {
      schemaVersion: RESULT_SCHEMA_VERSION,
      ...(options.toolVersion ? { toolVersion: options.toolVersion } : {}),
      root: options.rootDir ?? process.cwd(),
      status: options.status ?? "error",
      error: {
        code: error.code ?? "INTERNAL",
        message: error.message,
      },
      errors: [error.message],
      diagnostics: [],
    },
    null,
    2,
  );
}
