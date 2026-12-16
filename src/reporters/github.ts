import path from "node:path";

import type { Diagnostic, LintResult } from "../types.js";

/** Escape a value for a GitHub Actions workflow command property or body. */
function escapeData(value: string): string {
  return value.replace(/%/g, "%25").replace(/\r/g, "%0D").replace(/\n/g, "%0A");
}

function escapeProperty(value: string): string {
  return escapeData(value).replace(/:/g, "%3A").replace(/,/g, "%2C");
}

function relative(file: string): string {
  return path.relative(process.cwd(), file).split(path.sep).join("/");
}

/**
 * Render diagnostics as GitHub Actions annotations, so a lint run annotates the
 * pull request diff without an extra action.
 */
export function renderGithub(result: LintResult): string {
  return result.diagnostics
    .map((diagnostic: Diagnostic) => {
      const level = diagnostic.severity === "error" ? "error" : "warning";
      const properties = [
        `file=${escapeProperty(relative(diagnostic.file))}`,
        `line=${diagnostic.line}`,
        `col=${diagnostic.column}`,
        `title=${escapeProperty(diagnostic.rule)}`,
      ].join(",");
      return `::${level} ${properties}::${escapeData(diagnostic.message)}`;
    })
    .join("\n");
}
