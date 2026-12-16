import path from "node:path";

import type { Diagnostic, LintResult } from "../types.js";

export type GithubOptions = { rootDir?: string };

/** Escape a value for a GitHub Actions workflow command property or body. */
function escapeData(value: string): string {
  return value.replace(/%/g, "%25").replace(/\r/g, "%0D").replace(/\n/g, "%0A");
}

function escapeProperty(value: string): string {
  return escapeData(value).replace(/:/g, "%3A").replace(/,/g, "%2C");
}

function relative(file: string, rootDir: string): string {
  if (!path.isAbsolute(file)) return file.split(path.sep).join("/");
  return path.relative(rootDir, file).split(path.sep).join("/");
}

/**
 * Render diagnostics as GitHub Actions annotations, so a lint run annotates the
 * pull request diff without an extra action.
 */
export function renderGithub(result: LintResult, options: GithubOptions = {}): string {
  const rootDir = options.rootDir ?? result.rootDir ?? process.cwd();
  return result.diagnostics
    .map((diagnostic: Diagnostic) => {
      const level = diagnostic.severity === "error" ? "error" : "warning";
      const properties = [
        `file=${escapeProperty(relative(diagnostic.file, rootDir))}`,
        `line=${diagnostic.line}`,
        `col=${diagnostic.column}`,
        `title=${escapeProperty(diagnostic.rule)}`,
      ].join(",");
      return `::${level} ${properties}::${escapeData(diagnostic.message)}`;
    })
    .join("\n");
}
