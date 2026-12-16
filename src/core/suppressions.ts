/**
 * Inline suppression comments.
 *
 * Supported forms, in `//`, `/* *\/`, `<!-- -->`, and `{# #}` comments:
 *
 *   // twlint-disable-next-line no-raw-colors, prefer-theme-scale
 *   // twlint-disable-line no-important-abuse
 *   // twlint-disable no-magic-spacing
 *   // twlint-enable no-magic-spacing
 *
 * A directive without rule ids applies to every rule. `disable` and `enable`
 * apply from their own line onward, matching ESLint's block comments. Block
 * comments and HTML comments may span multiple lines; the directive is
 * attributed to the line where it appears. Comment-like text inside string
 * literals is ignored.
 */

import type { Diagnostic } from "../types.js";

export type SuppressionDirectiveKind = "disable" | "enable" | "next-line" | "this-line";

export type SuppressionDirective = {
  /** One-based source line containing the directive text. */
  line: number;
  kind: SuppressionDirectiveKind;
  /** Rule ids named in the directive, or `null` when it applies to all rules. */
  rules: string[] | null;
};

export type SuppressionInfo = {
  directives: SuppressionDirective[];
  /** Rule ids named in directives, in first-seen order. */
  rules: string[];
  /** Lines of directives that apply to every rule. */
  wildcardLines: number[];
};

type Directives = {
  line: number;
  kind: SuppressionDirectiveKind;
  rules: Set<string> | null;
};

type CommentSpan = {
  bodyStart: number;
  bodyEnd: number;
  /** Line number where the comment opening token starts. */
  line: number;
};

type StringEnd = { end: number; newlines: number };

const DIRECTIVE_RE = /twlint-(disable-next-line|disable-line|disable|enable)(?![-\w])([^\n]*)/g;

/**
 * Find the end of a string literal starting at `start`. Unterminated
 * single/double quoted strings are rejected (returns `null`) so prose
 * apostrophes do not swallow later comments on the line.
 */
function findStringEnd(text: string, start: number, quote: string): StringEnd | null {
  let i = start + 1;
  let newlines = 0;

  while (i < text.length) {
    const char = text[i];
    if (char === "\\") {
      if (text[i + 1] === "\r" && text[i + 2] === "\n") {
        newlines++;
        i += 3;
        continue;
      }
      if (text[i + 1] === "\n" || text[i + 1] === "\r") {
        newlines++;
        i += 2;
        continue;
      }
      i += 2;
      continue;
    }
    if (char === quote) return { end: i + 1, newlines };
    if (char === "\n") {
      if (quote !== "`") return null;
      newlines++;
      i++;
      continue;
    }
    if (char === "\r" && quote !== "`") return null;
    i++;
  }

  return null;
}

/** Scan the whole source for comment bodies, skipping string literals. */
function collectCommentSpans(text: string): CommentSpan[] {
  const spans: CommentSpan[] = [];
  let line = 1;
  let i = 0;

  while (i < text.length) {
    const char = text[i];

    if (char === "\n") {
      line++;
      i++;
      continue;
    }

    if (char === "'" || char === '"' || char === "`") {
      const found = findStringEnd(text, i, char);
      if (found) {
        line += found.newlines;
        i = found.end;
      } else {
        i++;
      }
      continue;
    }

    if (char === "/" && text[i + 1] === "/") {
      const bodyStart = i + 2;
      let j = bodyStart;
      while (j < text.length && text[j] !== "\n") j++;
      let bodyEnd = j;
      if (bodyEnd > bodyStart && text[bodyEnd - 1] === "\r") bodyEnd--;
      spans.push({ bodyStart, bodyEnd, line });
      i = j;
      continue;
    }

    if (char === "/" && text[i + 1] === "*") {
      const startLine = line;
      const bodyStart = i + 2;
      let j = bodyStart;
      while (j < text.length && !(text[j] === "*" && text[j + 1] === "/")) {
        if (text[j] === "\n") line++;
        j++;
      }
      const bodyEnd = j;
      if (j < text.length) j += 2;
      spans.push({ bodyStart, bodyEnd, line: startLine });
      i = j;
      continue;
    }

    if (char === "<" && text.startsWith("<!--", i)) {
      const startLine = line;
      const bodyStart = i + 4;
      let j = bodyStart;
      while (j < text.length && !text.startsWith("-->", j)) {
        if (text[j] === "\n") line++;
        j++;
      }
      const bodyEnd = j;
      if (text.startsWith("-->", j)) j += 3;
      spans.push({ bodyStart, bodyEnd, line: startLine });
      i = j;
      continue;
    }

    if (char === "{" && text[i + 1] === "#") {
      const startLine = line;
      const bodyStart = i + 2;
      let j = bodyStart;
      while (j < text.length && !text.startsWith("#}", j)) {
        if (text[j] === "\n") line++;
        j++;
      }
      const bodyEnd = j;
      if (text.startsWith("#}", j)) j += 2;
      spans.push({ bodyStart, bodyEnd, line: startLine });
      i = j;
      continue;
    }

    i++;
  }

  return spans;
}

function parseRules(rest: string): Set<string> | null {
  const withoutDescription = rest.split(/\s--\s/)[0] ?? rest;
  const ids = withoutDescription
    .replace(/-->/g, "")
    .replace(/\*\//g, "")
    .replace(/#\}/g, "")
    .split(/[\s,]+/)
    .map((id) => id.trim())
    .filter(Boolean);
  return ids.length > 0 ? new Set(ids) : null;
}

function collectDirectives(text: string): Directives[] {
  const directives: Directives[] = [];

  for (const span of collectCommentSpans(text)) {
    const body = text.slice(span.bodyStart, span.bodyEnd);
    const directiveRe = new RegExp(DIRECTIVE_RE.source, "g");
    let match: RegExpExecArray | null;

    while ((match = directiveRe.exec(body)) !== null) {
      if (match[0].length === 0) {
        directiveRe.lastIndex++;
        continue;
      }

      let lineOffset = 0;
      for (let i = 0; i < match.index; i++) {
        if (body[i] === "\n") lineOffset++;
      }

      const kind =
        match[1] === "disable-next-line"
          ? "next-line"
          : match[1] === "disable-line"
            ? "this-line"
            : (match[1] as "disable" | "enable");

      directives.push({
        line: span.line + lineOffset,
        kind,
        rules: parseRules(match[2] ?? ""),
      });
    }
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

  const lineRanges: Range[] = [];
  const blockDirectives: Directives[] = [];
  const mentionedRules = new Set<string>();

  for (const directive of directives) {
    if (directive.kind === "this-line" || directive.kind === "next-line") {
      const from = directive.kind === "this-line" ? directive.line : directive.line + 1;
      lineRanges.push({ from, to: from, rules: directive.rules });
    } else {
      blockDirectives.push(directive);
    }
    if (directive.rules) {
      for (const rule of directive.rules) mentionedRules.add(rule);
    }
  }

  // Each named rule has its own suppression timeline, so `enable a` only
  // closes `a` even when it was disabled alongside `b` or by a bare disable.
  const blockRangesByRule = new Map<string, Array<{ from: number; to: number }>>();
  for (const rule of mentionedRules) {
    const ranges: Array<{ from: number; to: number }> = [];
    let open: number | null = null;
    for (const directive of blockDirectives) {
      if (directive.rules !== null && !directive.rules.has(rule)) continue;
      if (directive.kind === "disable") {
        if (open === null) open = directive.line;
      } else if (open !== null) {
        ranges.push({ from: open, to: directive.line - 1 });
        open = null;
      }
    }
    if (open !== null) ranges.push({ from: open, to: Number.POSITIVE_INFINITY });
    blockRangesByRule.set(rule, ranges);
  }

  // Rules never named in any directive only follow bare disable/enable blocks.
  const wildcardRanges: Array<{ from: number; to: number }> = [];
  let wildcardOpen: number | null = null;
  for (const directive of blockDirectives) {
    if (directive.rules !== null) continue;
    if (directive.kind === "disable") {
      if (wildcardOpen === null) wildcardOpen = directive.line;
    } else if (wildcardOpen !== null) {
      wildcardRanges.push({ from: wildcardOpen, to: directive.line - 1 });
      wildcardOpen = null;
    }
  }
  if (wildcardOpen !== null) {
    wildcardRanges.push({ from: wildcardOpen, to: Number.POSITIVE_INFINITY });
  }

  return (line, rule) => {
    if (
      lineRanges.some(
        (range) => line >= range.from && line <= range.to && appliesTo(range.rules, rule),
      )
    ) {
      return true;
    }

    const ruleRanges = blockRangesByRule.get(rule);
    if (ruleRanges) {
      return ruleRanges.some((range) => line >= range.from && line <= range.to);
    }

    return wildcardRanges.some((range) => line >= range.from && line <= range.to);
  };
}

/** Drop diagnostics suppressed by inline comments in `text`. */
export function filterSuppressed(diagnostics: Diagnostic[], text: string): Diagnostic[] {
  if (!text.includes("twlint-")) return diagnostics;

  const isSuppressed = createSuppressionMatcher(text);
  return diagnostics.filter((diagnostic) => !isSuppressed(diagnostic.line, diagnostic.rule));
}

/**
 * List suppression directives in `text` with their source lines and rule ids.
 * Useful for diagnostics that report unknown rule ids or suppressed counts.
 */
export function inspectSuppressions(text: string): SuppressionInfo {
  const directives: SuppressionDirective[] = collectDirectives(text).map((directive) => ({
    line: directive.line,
    kind: directive.kind,
    rules: directive.rules ? [...directive.rules] : null,
  }));

  const rules: string[] = [];
  const seen = new Set<string>();
  const wildcardLines: number[] = [];
  for (const directive of directives) {
    if (directive.rules === null) {
      wildcardLines.push(directive.line);
      continue;
    }
    for (const rule of directive.rules) {
      if (seen.has(rule)) continue;
      seen.add(rule);
      rules.push(rule);
    }
  }

  return { directives, rules, wildcardLines };
}

/**
 * Report suppression directives naming rule ids not in `knownRules`.
 * Each entry carries the directive line and the unknown id.
 */
export function findUnknownSuppressionRules(
  text: string,
  knownRules: Iterable<string> | ReadonlySet<string>,
): Array<{ line: number; rule: string }> {
  const known = knownRules instanceof Set ? knownRules : new Set(knownRules);
  const unknown: Array<{ line: number; rule: string }> = [];

  for (const directive of collectDirectives(text)) {
    if (directive.rules === null) continue;
    for (const rule of directive.rules) {
      if (!known.has(rule)) unknown.push({ line: directive.line, rule });
    }
  }

  return unknown;
}
