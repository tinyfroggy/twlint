/**
 * Inline suppression comments.
 *
 * Supported forms, in `//`, `/* *\/`, and `<!-- -->` comments:
 *
 *   // twlint-disable-next-line no-raw-colors, prefer-theme-scale
 *   // twlint-disable-line no-important-abuse
 *   // twlint-disable no-magic-spacing
 *   // twlint-enable no-magic-spacing
 *
 * A directive without rule ids applies to every rule. `disable` and `enable`
 * apply from their own line onward, matching ESLint's block comments.
 */

import type { Diagnostic } from "../types.js";

type Directives = {
  line: number;
  kind: "disable" | "enable" | "next-line" | "this-line";
  rules: Set<string> | null;
};

const DIRECTIVE_RE = /twlint-(disable-next-line|disable-line|disable|enable)\b([^\n]*)/;

/** Extract the comment portion of a line, trailing comments included. */
function commentText(line: string): string {
  const lineComment = line.indexOf("//");
  if (lineComment !== -1) return line.slice(lineComment + 2);

  for (const [open, close] of [
    ["/*", "*/"],
    ["<!--", "-->"],
    ["{#", "#}"],
  ] as const) {
    const start = line.indexOf(open);
    if (start === -1) continue;
    const body = line.slice(start + open.length);
    return close && body.includes(close) ? body.slice(0, body.indexOf(close)) : body;
  }

  return "";
}

function parseRules(rest: string): Set<string> | null {
  const withoutDescription = rest.split(/\s--\s/)[0] ?? rest;
  const ids = withoutDescription
    .replace(/-->/g, "")
    .replace(/\*\//g, "")
    .split(/[\s,]+/)
    .map((id) => id.trim())
    .filter(Boolean);
  return ids.length > 0 ? new Set(ids) : null;
}

function collectDirectives(text: string): Directives[] {
  const directives: Directives[] = [];
  const lines = text.split("\n");

  for (let index = 0; index < lines.length; index++) {
    const body = commentText(lines[index]);
    if (!body) continue;

    const match = DIRECTIVE_RE.exec(body);
    if (!match) continue;

    const kind =
      match[1] === "disable-next-line"
        ? "next-line"
        : match[1] === "disable-line"
          ? "this-line"
          : match[1];

    directives.push({
      line: index + 1,
      kind: kind as Directives["kind"],
      rules: parseRules(match[2] ?? ""),
    });
  }

  return directives;
}

type Range = { from: number; to: number; rules: Set<string> | null };

function appliesTo(rules: Set<string> | null, rule: string): boolean {
  return rules === null || rules.has(rule);
}

/** Build a predicate deciding whether a diagnostic is suppressed. */
export function createSuppressionMatcher(text: string): (line: number, rule: string) => boolean {
  const directives = collectDirectives(text);
  if (directives.length === 0) return () => false;

  const ranges: Range[] = [];
  const open = new Map<string, { line: number; rules: Set<string> | null }>();

  for (const directive of directives) {
    if (directive.kind === "this-line" || directive.kind === "next-line") {
      const from = directive.kind === "this-line" ? directive.line : directive.line + 1;
      ranges.push({ from, to: from, rules: directive.rules });
      continue;
    }

    if (directive.kind === "disable") {
      for (const key of directive.rules ?? ["*"]) {
        if (!open.has(key)) open.set(key, { line: directive.line, rules: directive.rules });
      }
      continue;
    }

    // `enable` closes the matching open disables. A bare `enable` closes every
    // open disable, whatever ids it listed.
    if (directive.rules === null) {
      for (const [key, range] of open) {
        ranges.push({ from: range.line, to: directive.line - 1, rules: range.rules });
        open.delete(key);
      }
      continue;
    }

    for (const key of directive.rules) {
      const range = open.get(key);
      if (!range) continue;
      ranges.push({ from: range.line, to: directive.line - 1, rules: range.rules });
      open.delete(key);
    }
  }

  for (const range of open.values()) {
    ranges.push({ from: range.line, to: Number.POSITIVE_INFINITY, rules: range.rules });
  }

  return (line, rule) =>
    ranges.some((range) => line >= range.from && line <= range.to && appliesTo(range.rules, rule));
}

/** Drop diagnostics suppressed by inline comments in `text`. */
export function filterSuppressed(diagnostics: Diagnostic[], text: string): Diagnostic[] {
  if (!text.includes("twlint-")) return diagnostics;

  const isSuppressed = createSuppressionMatcher(text);
  return diagnostics.filter((diagnostic) => !isSuppressed(diagnostic.line, diagnostic.rule));
}
