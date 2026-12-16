import path from "node:path";

import { resolveExtractionCache } from "./cache.js";
import { parseClassName, VARIANT_CLASS_FUNCTIONS } from "./utils.js";
import { parseColor } from "./color-values.js";

import type { Diagnostic } from "../types.js";
import type { Lab } from "./color-values.js";
import type { RuleExtractionCache } from "./cache.js";
import type { ExtractedClassList } from "./utils.js";
import type { ClassPolicy, CustomRuleOptions, NoRawColorsContract } from "./types.js";

export function positionAtOffset(
  fileText: string,
  offset: number,
): { line: number; column: number } {
  const before = fileText.slice(0, offset);
  const lines = before.split("\n");
  return { line: lines.length, column: (lines.at(-1) ?? "").length + 1 };
}

export function diag(
  filePath: string,
  fileText: string,
  offset: number,
  message: string,
  rule: string,
  fixOrRoot?: { range: [number, number]; text: string } | string,
  suggestionsOrRoot?: string[] | string,
  rootDir?: string,
): Diagnostic {
  let fix: { range: [number, number]; text: string } | undefined;
  let suggestions: string[] | undefined;
  let root = rootDir;
  if (typeof fixOrRoot === "string") {
    root = fixOrRoot;
  } else {
    fix = fixOrRoot;
    if (typeof suggestionsOrRoot === "string") root = suggestionsOrRoot;
    else suggestions = suggestionsOrRoot;
  }
  const pos = positionAtOffset(fileText, offset);
  return {
    file: path.relative(root ?? process.cwd(), filePath),
    line: pos.line,
    column: pos.column,
    severity: "warning",
    rule,
    message,
    source: "tw",
    ...(fix ? { fix } : {}),
    ...(suggestions && suggestions.length > 0 ? { suggestions } : {}),
  };
}

export type ParsedToken = {
  variants: string;
  base: string;
  leadingImportant: boolean;
  trailingImportant: boolean;
  negative: boolean;
};

export function parseToken(className: string): ParsedToken {
  const parsed = parseClassName(className);
  return {
    variants: parsed.variant,
    base: parsed.base,
    leadingImportant: parsed.leadingImportant,
    trailingImportant: parsed.trailingImportant,
    negative: parsed.negative,
  };
}

/** Rebuild a class from a parsed token, preserving variants, `!`, and `-`. */
export function buildToken(token: ParsedToken, base = token.base): string {
  const variants = token.variants ? `${token.variants}:` : "";
  const leading = token.leadingImportant ? "!" : "";
  const negative = token.negative ? "-" : "";
  const trailing = token.trailingImportant ? "!" : "";
  return `${variants}${leading}${negative}${base}${trailing}`;
}

/** Rebuild a class around a new base, keeping variants, `!`, and `-`. */
export function withBase(original: string, newBase: string): string {
  const parsed = parseClassName(original);
  const prefix = parsed.variants.length > 0 ? `${parsed.variants.join(":")}:` : "";
  const leading = parsed.leadingImportant ? "!" : "";
  const trailing = parsed.trailingImportant ? "!" : "";
  const negative = parsed.negative ? "-" : "";
  return `${prefix}${leading}${negative}${newBase}${trailing}`;
}

/** Canonical identity for duplicate/comparison checks, normalizing `!` position. */
export function classIdentity(className: string): string {
  const parsed = parseClassName(className);
  return [
    parsed.variant,
    parsed.negative ? "neg" : "",
    parsed.important ? "imp" : "",
    parsed.base,
  ].join("|");
}

export function compilePatterns(patterns?: string[]): RegExp[] {
  return (patterns ?? []).map((pattern) => {
    const source = pattern
      .replace(/[.+^${}()|[\]\\]/g, "\\$&")
      .replace(/\*/g, ".*")
      .replace(/\?/g, ".");
    return new RegExp(`^${source}$`);
  });
}

export type CompiledPolicy = {
  allow: RegExp[];
  deny: RegExp[];
};

export function compilePolicy(policy?: ClassPolicy): CompiledPolicy {
  return {
    allow: compilePatterns(policy?.allow),
    deny: compilePatterns(policy?.deny),
  };
}

/**
 * Pattern candidates for a token. Base-scoped patterns (no variant prefix)
 * match tokens with variants/important/negative; a pattern that includes a
 * variant still matches only tokens carrying that full form.
 */
export function policyCandidates(token: string): string[] {
  const parsed = parseClassName(token);
  const negative = parsed.negative ? "-" : "";
  const core = `${negative}${parsed.base}`;
  const candidates = new Set<string>([token, core]);
  if (parsed.leadingImportant) {
    candidates.add(`!${core}`);
    if (parsed.trailingImportant) candidates.add(`!${core}!`);
  }
  if (parsed.trailingImportant) candidates.add(`${core}!`);
  if (parsed.variant) {
    candidates.add(`${parsed.variant}:${core}`);
    if (parsed.leadingImportant) candidates.add(`${parsed.variant}:!${core}`);
    if (parsed.trailingImportant) candidates.add(`${parsed.variant}:${core}!`);
  }
  return [...candidates];
}

export function matchesAny(patterns: RegExp[], token: string): boolean {
  if (patterns.length === 0) return false;
  const candidates = policyCandidates(token);
  return patterns.some((pattern) => candidates.some((candidate) => pattern.test(candidate)));
}

export type PolicyDecision = "deny" | "allow" | "none";

/**
 * Shared allow/deny evaluation. `deny` always wins over `allow`. With
 * `denyOnly`, an empty `allow` list makes `deny` the sole trigger (other
 * tokens are treated as allowed), matching `no-raw-colors` policy.
 */
export function evaluatePolicy(
  token: string,
  policy: CompiledPolicy,
  options: { denyOnly?: boolean } = {},
): PolicyDecision {
  if (matchesAny(policy.deny, token)) return "deny";
  if (matchesAny(policy.allow, token)) return "allow";
  if (options.denyOnly && policy.deny.length > 0 && policy.allow.length === 0) {
    return "allow";
  }
  return "none";
}

export type CompiledContract = {
  match: RegExp;
  policy: CompiledPolicy;
  message?: string;
};

export function compileContracts(contracts?: NoRawColorsContract[]): CompiledContract[] {
  return (contracts ?? []).flatMap((contract) => {
    try {
      return [
        {
          match: new RegExp(contract.pattern),
          policy: compilePolicy(contract),
          message: contract.message,
        },
      ];
    } catch {
      // An invalid pattern is ignored rather than failing the whole rule.
      return [];
    }
  });
}

export function contractFor(
  contracts: CompiledContract[],
  component: string | undefined,
): CompiledContract | undefined {
  if (!component) return undefined;
  return contracts.find((entry) => {
    entry.match.lastIndex = 0;
    return entry.match.test(component);
  });
}

export function applyMessage(template: string, data: Record<string, string>): string {
  return template.replace(/\{\{(\w+)\}\}/g, (_, key: string) => data[key] ?? "");
}

export function formatTokenList(colors: ReadonlySet<string>, limit = 12): string {
  const names = [...colors].sort();
  const shown = names
    .slice(0, limit)
    .map((name) => `\`${name}\``)
    .join(", ");
  return names.length <= limit ? shown : `${shown} (+${names.length - limit} more)`;
}

/** Placeholder values for a custom `message`. */
export function messageData(
  className: string,
  options: CustomRuleOptions | undefined,
  replacements: string[],
): Record<string, string> {
  const tokens = options?.themeColors;
  return {
    className,
    file: options?.themeFile ?? "",
    tokens: tokens ? formatTokenList(tokens) : "",
    suggestions: replacements.join(", "),
  };
}

/** Theme tokens that parse to a color, for nearest-color suggestions. */
const colorValueCache = new WeakMap<ReadonlySet<string>, Map<string, Lab>>();

export function themeColorValues(options?: CustomRuleOptions): Map<string, Lab> {
  if (!options?.themeColors || !options.resolveColor) return new Map();

  const cached = colorValueCache.get(options.themeColors);
  if (cached) return cached;

  const values = new Map<string, Lab>();
  for (const name of options.themeColors) {
    const raw = options.resolveColor(name);
    const lab = raw ? parseColor(raw) : null;
    if (lab) values.set(name, lab);
  }

  colorValueCache.set(options.themeColors, values);
  return values;
}

export function themeTarget(options?: CustomRuleOptions): string {
  if (options?.themeFile) return `\`${options.themeFile}\``;
  return options?.tailwindVersion === 3 ? "`tailwind.config.js`" : "global CSS";
}

export function tokenRangeAt(site: ExtractedClassList, index: number): [number, number] | null {
  return site.ranges[index] ?? null;
}

export function classSites(
  text: string,
  filePath: string,
  options?: CustomRuleOptions,
  functions: Set<string> = VARIANT_CLASS_FUNCTIONS,
): ExtractedClassList[] {
  return cacheFor(text, filePath, options).classSites(functions);
}

export function cacheFor(
  text: string,
  filePath: string,
  options?: CustomRuleOptions,
): RuleExtractionCache {
  return resolveExtractionCache(text, filePath, options?.cache);
}

export type ClassReplacement = { range: [number, number]; text: string };

/**
 * Rebuild one class site after replacing occurrence `atIndex` with
 * `additions` and dropping the occurrence indices in `removals`. Returns
 * `null` unless the tokens are a simple whitespace-separated run, so a fix can
 * never rewrite code it does not understand.
 */
export function replaceSiteClasses(
  text: string,
  site: ExtractedClassList,
  atIndex: number,
  additions: string[],
  removals: Set<number>,
): ClassReplacement | null {
  if (site.ranges.length !== site.classes.length) return null;
  const ranges = site.ranges;
  for (const range of ranges) {
    if (!range || range[0] < 0 || range[1] > text.length || range[0] > range[1]) return null;
  }

  const sorted = [...ranges].sort((a, b) => a[0] - b[0]);
  const start = sorted[0]?.[0];
  const end = sorted.at(-1)?.[1];
  if (start === undefined || end === undefined) return null;

  for (let i = 1; i < sorted.length; i++) {
    const gap = text.slice(sorted[i - 1][1], sorted[i][0]);
    if (!/^\s*$/.test(gap)) return null;
  }

  const next: string[] = [];
  for (let i = 0; i < site.classes.length; i++) {
    if (i === atIndex) next.push(...additions);
    if (!removals.has(i)) next.push(site.classes[i]);
  }

  const replacement = next.join(" ");
  if (replacement === text.slice(start, end)) return null;
  return { range: [start, end], text: replacement };
}
