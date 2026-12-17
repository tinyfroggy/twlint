import path from "node:path";

import { makeAnsi } from "../core/color.js";

import type { Diagnostic, LintResult } from "../types.js";

export type PrettyOptions = {
  color?: boolean;
  rootDir?: string;
};

function formatDuration(ms: number): string {
  if (ms < 1000) return `${Math.round(ms)}ms`;
  return `${(ms / 1000).toFixed(1)}s`;
}

export function renderPretty(result: LintResult, options: PrettyOptions = {}): string {
  const color = options.color ?? true;
  const ANSI = makeAnsi(color);
  const rootDir = options.rootDir ?? result.rootDir ?? process.cwd();
  const skippedRules = result.skippedRules ?? [];
  const failedRules = result.failedRules ?? [];
  const skippedFiles = result.skippedFiles ?? [];
  const pending = result.pendingChanges ?? result.changes?.length ?? 0;
  const hiddenWarnings = result.hiddenWarnings ?? 0;

  const extras: string[] = [];
  if (skippedFiles.length > 0) {
    const problems = skippedFiles.filter((item) => item.reason !== "not-relevant");
    const nonRelevant = skippedFiles.length - problems.length;
    if (problems.length > 0) {
      extras.push(
        `${ANSI.yellow}Skipped ${problems.length} file(s):${ANSI.reset}\n` +
          problems
            .slice(0, 20)
            .map(
              (item) =>
                `  ${ANSI.dim}- ${relPath(item.file, rootDir)}: ${item.reason}${item.message ? ` (${item.message})` : ""}${ANSI.reset}`,
            )
            .join("\n") +
          (problems.length > 20
            ? `\n  ${ANSI.dim}... and ${problems.length - 20} more${ANSI.reset}`
            : ""),
      );
    }
    if (nonRelevant > 0) {
      extras.push(`${ANSI.dim}${nonRelevant} matched file(s) had no class markers.${ANSI.reset}`);
    }
  }
  if (failedRules.length > 0) {
    extras.push(
      `${ANSI.red}Failed rules:${ANSI.reset}\n` +
        failedRules
          .map((rule) => `  ${ANSI.red}- ${rule.id}: ${rule.message}${ANSI.reset}`)
          .join("\n"),
    );
  }
  if (skippedRules.length > 0) extras.push(renderSkipped(skippedRules, color));
  if (result.warnings?.length) {
    extras.push(
      result.warnings.map((warning) => `${ANSI.yellow}!${ANSI.reset} ${warning}`).join("\n"),
    );
  }
  if (result.errors?.length) {
    extras.push(result.errors.map((error) => `${ANSI.red}error:${ANSI.reset} ${error}`).join("\n"));
  }
  const tail = extras.length > 0 ? `\n${extras.join("\n")}` : "";

  if (result.diagnostics.length === 0 && pending === 0) {
    let base: string;
    if (result.status === "empty" || result.scannedFiles === 0) {
      base = `No files were scanned (matched ${result.matchedFiles}, scanned ${result.scannedFiles}).`;
    } else if (failedRules.length > 0 || result.errors?.length) {
      base = `Scan did not complete cleanly. Scanned ${result.scannedFiles} file(s) in ${formatDuration(result.elapsedMilliseconds)}.`;
    } else if (hiddenWarnings > 0) {
      base = `${hiddenWarnings} warning(s) hidden by --quiet. Scanned ${result.scannedFiles} file(s) in ${formatDuration(result.elapsedMilliseconds)}.`;
    } else {
      base = `No issues found. Scanned ${result.scannedFiles} file(s) in ${formatDuration(result.elapsedMilliseconds)}.`;
    }
    return `${base}${tail}`;
  }

  if (pending > 0 && result.diagnostics.length === 0) {
    const base = `${pending} file(s) would be changed. Re-run with --fix to write them.`;
    return `${base}${tail}`;
  }

  const lines: string[] = [];
  const groups = groupDiagnostics(result.diagnostics);

  for (const group of groups) {
    renderGroup(group, lines, ANSI, rootDir);
    lines.push("");
  }

  const errors = result.diagnostics.filter((d) => d.severity === "error").length;
  const warnings = result.diagnostics.length - errors;
  const parts: string[] = [];
  if (errors > 0) parts.push(`${ANSI.red}${errors} error${errors !== 1 ? "s" : ""}${ANSI.reset}`);
  if (warnings > 0)
    parts.push(`${ANSI.yellow}${warnings} warning${warnings !== 1 ? "s" : ""}${ANSI.reset}`);

  lines.push(
    `${ANSI.bold}Found ${parts.join(` ${ANSI.bold}+ `)}${ANSI.bold}.${ANSI.reset} Scanned ${result.scannedFiles} file(s) in ${ANSI.cyan}${formatDuration(result.elapsedMilliseconds)}${ANSI.reset}.${
      hiddenWarnings > 0 ? ` ${hiddenWarnings} warning(s) hidden by --quiet.` : ""
    }${pending > 0 ? ` ${pending} file(s) would be changed by --fix.` : ""}`,
  );

  if (tail) lines.push(tail);
  return lines.join("\n");
}

export function renderSkipped(skipped: LintResult["skippedRules"], color = true): string {
  const ANSI = makeAnsi(color);
  const lines = [`${ANSI.dim}Skipped rules:${ANSI.reset}`];
  for (const rule of skipped) {
    lines.push(`  ${ANSI.dim}- ${rule.id}: ${rule.reason}${ANSI.reset}`);
  }
  return lines.join("\n");
}

type DiagnosticGroup = {
  rule: string;
  message: string;
  severity: Diagnostic["severity"];
  locations: { file: string; line: number; detail?: string }[];
};

function groupDiagnostics(diagnostics: Diagnostic[]): DiagnosticGroup[] {
  const map = new Map<string, DiagnosticGroup>();

  for (const d of diagnostics) {
    const message = summarizeMessage(d);
    const key = `${d.rule}\0${message}`;
    let group = map.get(key);
    if (!group) {
      group = {
        rule: d.rule,
        message,
        severity: d.severity,
        locations: [],
      };
      map.set(key, group);
    }
    group.locations.push({
      file: d.file,
      line: d.line,
      detail: d.message !== message ? d.message : undefined,
    });
  }

  return [...map.values()];
}

function renderGroup(
  group: DiagnosticGroup,
  lines: string[],
  ANSI: Record<string, string>,
  rootDir: string,
): void {
  const count = group.locations.length;
  const countSuffix = count > 1 ? ` (${count})` : "";
  const mark = group.severity === "error" ? `${ANSI.red}\u2716` : `${ANSI.yellow}\u26A0`;

  lines.push(
    `  ${mark} ${group.message}${countSuffix}${ANSI.reset} ${ANSI.dim}${group.rule}${ANSI.reset}`,
  );

  for (const location of group.locations) {
    lines.push(`    ${ANSI.gray}${relPath(location.file, rootDir)}:${location.line}${ANSI.reset}`);
    if (location.detail) {
      lines.push(`      ${ANSI.dim}${location.detail}${ANSI.reset}`);
    }
  }
}

function summarizeMessage(diagnostic: Diagnostic): string {
  if (diagnostic.message.length > 140) {
    return `${diagnostic.message.slice(0, 137).trimEnd()}...`;
  }

  return diagnostic.message;
}

function relPath(filePath: string, rootDir: string): string {
  try {
    if (!path.isAbsolute(filePath)) return filePath;
    return path.relative(rootDir, filePath);
  } catch {
    return filePath;
  }
}
