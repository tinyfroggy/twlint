import path from "node:path";

import { makeAnsi } from "../core/color.js";

import type { DoctorReport, DoctorRule } from "../core/doctor.js";

export type DoctorOptions = { color?: boolean; rootDir?: string };

function statusLabel(rule: DoctorRule, ANSI: Record<string, string>): string {
  switch (rule.status) {
    case "active":
      return `${ANSI.green}active${ANSI.reset}`;
    case "off":
      return `${ANSI.dim}off${ANSI.reset}`;
    case "not-run":
      return `${ANSI.yellow}not-run${ANSI.reset}`;
    case "skipped":
      return `${ANSI.yellow}skipped${ANSI.reset}`;
  }
}

function rel(value: string | null, rootDir: string): string {
  if (!value) return "-";
  try {
    return path.relative(rootDir, path.resolve(rootDir, value)) || ".";
  } catch {
    return value;
  }
}

export function renderDoctor(report: DoctorReport, options: DoctorOptions = {}): string {
  const color = options.color ?? true;
  const ANSI = makeAnsi(color);
  const rootDir = options.rootDir ?? report.rootDir ?? process.cwd();
  const lines: string[] = [];
  lines.push(`${ANSI.bold}twlinter doctor${ANSI.reset}`);
  lines.push("");

  lines.push(`${ANSI.dim}Project${ANSI.reset}        ${rel(report.rootDir, rootDir)}`);
  if (report.tailwind) {
    lines.push(
      `${ANSI.dim}Tailwind${ANSI.reset}      v${report.tailwind.version}   ${ANSI.dim}${report.tailwind.major >= 4 ? "entry" : "config"}:${ANSI.reset} ${rel(report.tailwind.entry, rootDir)}`,
    );
  } else {
    lines.push(`${ANSI.dim}Tailwind${ANSI.reset}      ${ANSI.yellow}not found${ANSI.reset}`);
  }
  if (report.files) {
    lines.push(
      `${ANSI.dim}Files${ANSI.reset}         matched ${report.files.matchedFiles}, scanned ${report.files.scannedFiles ?? "?"}`,
    );
  }

  const ds = report.designSystem;
  lines.push(
    `${ANSI.dim}Design system${ANSI.reset} ${ds.loaded ? `${ANSI.green}loaded${ANSI.reset}` : ds.v3 ? `${ANSI.yellow}v3 JIT${ANSI.reset}` : `${ANSI.yellow}unavailable${ANSI.reset}`}   ${ANSI.dim}theme colors:${ANSI.reset} ${ds.themeColors}   ${ANSI.dim}dependencies:${ANSI.reset} ${ds.dependencies}`,
  );
  if (ds.themeFile) {
    lines.push(`${ANSI.dim}Theme file${ANSI.reset}    ${rel(ds.themeFile, rootDir)}`);
  }
  if (ds.error) {
    lines.push(`${ANSI.dim}Load error${ANSI.reset}    ${ANSI.red}${ds.error}${ANSI.reset}`);
  }
  lines.push("");

  const width = Math.max(...report.rules.map((rule) => rule.id.length), 4);
  const capWidth = Math.max(...report.rules.map((rule) => rule.capability.length), 10);

  for (const rule of report.rules) {
    const reason = rule.reason ? `  ${ANSI.dim}${rule.reason}${ANSI.reset}` : "";
    lines.push(
      `  ${rule.id.padEnd(width)}  ${ANSI.gray}${rule.capability.padEnd(capWidth)}${ANSI.reset}  ${statusLabel(rule, ANSI)}${reason}`,
    );
  }

  if (report.warnings.length > 0) {
    lines.push("");
    for (const warning of report.warnings) {
      lines.push(`  ${ANSI.yellow}!${ANSI.reset} ${warning}`);
    }
  }
  if (report.errors?.length) {
    lines.push("");
    for (const error of report.errors) {
      lines.push(`  ${ANSI.red}x${ANSI.reset} ${error}`);
    }
  }

  return lines.join("\n");
}

export function renderRules(rules: DoctorRule[], options: DoctorOptions = {}): string {
  const color = options.color ?? true;
  const ANSI = makeAnsi(color);
  const lines: string[] = [];
  const width = Math.max(...rules.map((rule) => rule.id.length), 4);
  const capWidth = Math.max(...rules.map((rule) => rule.capability.length), 10);

  for (const rule of rules) {
    lines.push(
      `  ${rule.id.padEnd(width)}  ${ANSI.gray}${rule.capability.padEnd(capWidth)}${ANSI.reset}  ${ANSI.dim}default: ${rule.defaultSeverity ?? rule.severity}${ANSI.reset}`,
    );
    lines.push(`    ${ANSI.dim}${rule.description}${ANSI.reset}`);
  }

  return lines.join("\n");
}
