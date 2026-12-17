import path from "node:path";

import type { LintResult } from "../types.js";

export type NdjsonOptions = { rootDir?: string };

function relative(file: string, rootDir: string): string {
  if (!path.isAbsolute(file)) return file.split(path.sep).join("/");
  return path.relative(rootDir, file).split(path.sep).join("/");
}

/** Newline-delimited JSON: one diagnostic per line, then a summary record. */
export function renderNdjson(result: LintResult, options: NdjsonOptions = {}): string {
  const rootDir = options.rootDir ?? result.rootDir ?? process.cwd();
  const lines: string[] = [];
  for (const diagnostic of result.diagnostics) {
    lines.push(
      JSON.stringify({
        type: "diagnostic",
        file: relative(diagnostic.file, rootDir),
        line: diagnostic.line,
        column: diagnostic.column,
        severity: diagnostic.severity,
        rule: diagnostic.rule,
        message: diagnostic.message,
        source: diagnostic.source,
        ...(diagnostic.fix ? { fix: diagnostic.fix } : {}),
        ...(diagnostic.applicable !== undefined ? { applicable: diagnostic.applicable } : {}),
      }),
    );
  }
  const errors = result.diagnostics.filter((d) => d.severity === "error").length;
  lines.push(
    JSON.stringify({
      type: "summary",
      schemaVersion: result.schemaVersion ?? 1,
      ...(result.toolVersion ? { toolVersion: result.toolVersion } : {}),
      root: rootDir,
      status: result.status ?? "clean",
      matchedFiles: result.matchedFiles,
      scannedFiles: result.scannedFiles,
      errorCount: errors,
      warningCount: result.diagnostics.length - errors,
      ...(result.skippedFiles?.length ? { skippedFiles: result.skippedFiles } : {}),
      ...(result.errors?.length ? { errors: result.errors } : {}),
      ...(result.warnings?.length ? { warnings: result.warnings } : {}),
      ...(result.cache ? { cache: result.cache } : {}),
    }),
  );
  return lines.join("\n");
}
