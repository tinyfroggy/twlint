import path from "node:path";

import { extractClassLists, extractHelperClassLists } from "../custom-rules/utils.js";
import { parseToken, buildToken } from "../custom-rules/helpers.js";
import { parseColor } from "../custom-rules/color-values.js";
import { collectJsClassSitesOrNull, isJsFile } from "../custom-rules/js-sites.js";

import type { RuleRunContext } from "../rules/run.js";
import type { Diagnostic } from "../types.js";

type TokenOccurrence = { token: string; start: number; end: number };

const canonicalCache = new WeakMap<object, Map<string, string | null>>();

/**
 * Fast, lazy `suggestCanonicalClasses`.
 *
 * Tailwind's `canonicalizeCandidates` eagerly builds a very large class map on
 * its first call (~1.6s / ~200 MB). We only pay that cost for tokens that can
 * plausibly canonicalize (arbitrary values `[...]` or important markers `!`);
 * ordinary utilities are left alone because they are already canonical.
 */
export function getCanonicalClassDiagnostics(ctx: RuleRunContext): Diagnostic[] {
  const design = ctx.designSystem as
    | {
        canonicalizeCandidates?: (classes: string[], options?: Record<string, unknown>) => string[];
      }
    | undefined;
  if (!design || typeof design.canonicalizeCandidates !== "function") return [];

  const sites = collectClassSites(ctx);
  const rootDir = ctx.rootDir ?? process.cwd();
  const diagnostics: Diagnostic[] = [];

  for (const site of sites) {
    const occurrences = tokenOccurrences(ctx.text, site);
    for (const occurrence of occurrences) {
      if (!mightCanonicalize(occurrence.token)) continue;

      const token = occurrence.token;
      const local = localCanonical(token, ctx);
      const canonical = local === undefined ? canonicalizeToken(design, token) : local;
      if (!canonical || canonical === token) continue;

      const pos = ctx.document.positionAt(occurrence.start);
      const endPos = ctx.document.positionAt(occurrence.end);
      diagnostics.push({
        file: relativePath(rootDir, ctx.file),
        line: pos.line + 1,
        column: pos.character + 1,
        endLine: endPos.line + 1,
        endColumn: endPos.character + 1,
        severity: "warning",
        rule: "suggestCanonicalClasses",
        message: `The class \`${token}\` can be written as \`${canonical}\`.`,
        suggestions: [canonical],
        fix: { range: [occurrence.start, occurrence.end], text: canonical },
        applicable: true,
        source: "tw",
      });
    }
  }

  return diagnostics;
}

function collectClassSites(ctx: RuleRunContext): Array<{ offset: number; classes: string[] }> {
  const text = ctx.text;
  if (isJsFile(ctx.file)) {
    const jsSites = collectJsClassSitesOrNull(text);
    if (jsSites !== null) return jsSites;
  }
  return [...extractClassLists(text), ...extractHelperClassLists(text)];
}

function tokenOccurrences(
  text: string,
  site: { offset: number; classes: string[] },
): TokenOccurrence[] {
  const out: TokenOccurrence[] = [];
  let cursor = site.offset;
  for (const token of site.classes) {
    const at = text.indexOf(token, cursor);
    if (at === -1) continue;
    out.push({ token, start: at, end: at + token.length });
    cursor = at + token.length;
  }
  return out;
}

const SPACING_UTILITY_PREFIXES = new Set([
  "p",
  "px",
  "py",
  "pt",
  "pr",
  "pb",
  "pl",
  "ps",
  "pe",
  "m",
  "mx",
  "my",
  "mt",
  "mr",
  "mb",
  "ml",
  "ms",
  "me",
  "w",
  "h",
  "min-w",
  "max-w",
  "min-h",
  "max-h",
  "size",
  "top",
  "right",
  "bottom",
  "left",
  "inset",
  "inset-x",
  "inset-y",
  "start",
  "end",
  "gap",
  "gap-x",
  "gap-y",
  "space-x",
  "space-y",
  "basis",
  "translate-x",
  "translate-y",
  "scroll-m",
  "scroll-mt",
  "scroll-mb",
  "scroll-ml",
  "scroll-mr",
  "scroll-p",
  "scroll-pt",
  "scroll-pb",
  "scroll-pl",
  "scroll-pr",
]);

const COLOR_ARBITRARY_RE =
  /^(?:#|rgb\(|rgba\(|hsl\(|hsla\(|hwb\(|oklch\(|oklab\(|lab\(|lch\(|color\()/;

/**
 * Local canonicalizations that cover the common cases without invoking
 * Tailwind's expensive canonicalizeCandidates class-map builder. Returns:
 * - a string when a change was computed (including unchanged),
 * - `undefined` when the token is not locally handled (fallback allowed).
 */
export function localCanonical(token: string, ctx: RuleRunContext): string | null | undefined {
  const parsed = parseToken(token);
  if (!parsed.base.includes("[")) {
    // Leading important marker canonicalizes to trailing.
    if (parsed.leadingImportant) {
      return buildToken({ ...parsed, leadingImportant: false, trailingImportant: true });
    }
    return undefined;
  }

  let base = parsed.base;
  let negative = parsed.negative;
  let canonicalBase: string | null | undefined;

  // var(--name) -> (--name) for arbitrary variable values.
  const varMatch = /^([a-z][a-z0-9-]*)-\[var\((--[A-Za-z0-9_-]+)\)\]$/.exec(base);
  if (varMatch) {
    canonicalBase = `${varMatch[1]}-(${varMatch[2]})`;
  }

  // Arbitrary colors matching declared theme tokens.
  if (canonicalBase === undefined) {
    const colorMatch = /^([a-z][a-z0-9-]*)-\[([^\]]+)\]$/.exec(base);
    if (colorMatch && COLOR_ARBITRARY_RE.test(colorMatch[2]!)) {
      const prefix = colorMatch[1]!;
      if (prefix !== "text" || !/^\d/.test(colorMatch[2]!)) {
        const matched = matchThemeColor(colorMatch[2]!, ctx);
        canonicalBase = matched ? `${prefix}-${matched}` : null;
      }
    }
  }

  // Font-size arbitrary px/rem values matching declared --text-* tokens.
  if (canonicalBase === undefined) {
    const textMatch = /^text-\[(\d+(?:\.\d+)?)(px|rem)\]$/.exec(base);
    if (textMatch) {
      const px = textMatch[2] === "rem" ? Number(textMatch[1]) * 16 : Number(textMatch[1]);
      const name = ctx.theme?.fontSizes?.get(px);
      canonicalBase = name ? `text-${name}` : null;
    }
  }

  // Spacing/size/layout arbitrary lengths -> numeric spacing scale.
  if (canonicalBase === undefined) {
    const lenMatch = /^([a-z][a-z0-9-]*)-\[(-?\d+(?:\.\d+)?)(px|rem)\]$/.exec(base);
    if (lenMatch && SPACING_UTILITY_PREFIXES.has(lenMatch[1]!)) {
      const prefix = lenMatch[1]!;
      let px = Number(lenMatch[2]);
      if (lenMatch[3] === "rem") px *= 16;
      if (px < 0) {
        negative = !negative;
        px = Math.abs(px);
      }
      const spacingBase = ctx.theme?.spacingBase ?? 4;
      const scale = Math.round((px / spacingBase) * 10000) / 10000;
      if (Number.isFinite(scale)) {
        canonicalBase = `${prefix}-${String(scale)}`;
      }
    }
  }

  // Percent full-width/height shortcuts.
  if (canonicalBase === undefined) {
    const pctMatch = /^(w|h|size)-\[100%\]$/.exec(base);
    if (pctMatch) canonicalBase = `${pctMatch[1]}-full`;
  }

  // Other arbitrary values are not locally handled.
  if (canonicalBase === undefined) {
    if (parsed.leadingImportant) {
      return buildToken({ ...parsed, leadingImportant: false, trailingImportant: true }, base);
    }
    return undefined;
  }

  if (canonicalBase === null) {
    return parsed.leadingImportant
      ? buildToken({ ...parsed, leadingImportant: false, trailingImportant: true }, base)
      : token;
  }

  return buildToken(
    {
      ...parsed,
      leadingImportant: false,
      trailingImportant: parsed.trailingImportant || parsed.leadingImportant,
      negative,
    },
    canonicalBase.replace(/^-(?=[a-z])/, ""),
  );
}

function matchThemeColor(value: string, ctx: RuleRunContext): string | null {
  const lab = parseColor(value.replace(/_/g, " "));
  if (!lab) return null;
  const tokens = ctx.theme?.colors;
  const resolve = ctx.theme?.resolveColor;
  if (!tokens || !resolve) return null;
  for (const name of tokens) {
    const resolved = resolve(name);
    if (!resolved) continue;
    const tokenLab = parseColor(resolved);
    if (!tokenLab) continue;
    const distance = Math.hypot(lab[0] - tokenLab[0], lab[1] - tokenLab[1], lab[2] - tokenLab[2]);
    if (distance < 0.5) return name;
  }
  for (const name of ["black", "white"]) {
    const resolved = resolve(name);
    if (!resolved) continue;
    const tokenLab = parseColor(resolved);
    if (!tokenLab) continue;
    const distance = Math.hypot(lab[0] - tokenLab[0], lab[1] - tokenLab[1], lab[2] - tokenLab[2]);
    if (distance < 0.5) return name;
  }
  return null;
}

/** Tokens that Tailwind can canonicalize beyond simple spelling. */
export function mightCanonicalize(token: string): boolean {
  if (token.includes("[")) return true;
  if (token.startsWith("!")) return true;
  const lastVariantSeparator = token.lastIndexOf(":");
  if (lastVariantSeparator !== -1 && token[lastVariantSeparator + 1] === "!") return true;
  return false;
}

function canonicalizeToken(
  design: {
    canonicalizeCandidates?: (classes: string[], options?: Record<string, unknown>) => string[];
  },
  token: string,
): string | null {
  let cache = canonicalCache.get(design);
  if (!cache) {
    cache = new Map();
    canonicalCache.set(design, cache);
  }
  if (cache.has(token)) return cache.get(token) ?? null;

  let value: string | null = null;
  try {
    const result = design.canonicalizeCandidates!.call(design, [token]);
    value = typeof result?.[0] === "string" ? result[0] : null;
  } catch {
    value = null;
  }
  if (cache.size > 10_000) cache.clear();
  cache.set(token, value);
  return value;
}

function relativePath(rootDir: string, file: string): string {
  const absolute = path.isAbsolute(file) ? file : path.resolve(rootDir, file);
  return path.relative(rootDir, absolute).split(path.sep).join("/");
}
