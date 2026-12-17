import { VARIANT_CLASS_FUNCTIONS } from "../utils.js";
import {
  buildToken,
  cacheFor,
  classIdentity,
  classSites,
  diag,
  parseToken,
  tokenRangeAt,
} from "../helpers.js";

import type { Diagnostic } from "../../types.js";
import type { CustomRuleOptions } from "../types.js";

// ─── no-duplicate-utilities ─────────────────────────────────────────────────

export function checkNoDuplicateUtilities(
  text: string,
  filePath: string,
  options?: CustomRuleOptions,
): Diagnostic[] {
  const results: Diagnostic[] = [];
  for (const site of classSites(text, filePath, options)) {
    const seen = new Map<string, number[]>();
    for (let i = 0; i < site.classes.length; i++) {
      const key = classIdentity(site.classes[i]);
      const existing = seen.get(key);
      if (existing) existing.push(i);
      else seen.set(key, [i]);
    }
    for (const indices of seen.values()) {
      if (indices.length < 2) continue;
      const offendingIndex = indices[1];
      const display = site.classes[offendingIndex];
      const range = tokenRangeAt(site, offendingIndex);
      results.push(
        diag(
          filePath,
          text,
          range?.[0] ?? site.offset,
          `Duplicate utility \`${display}\` appears ${indices.length} times.`,
          "no-duplicate-utilities",
          options?.rootDir,
        ),
      );
    }
  }
  return results;
}

// ─── prefer-truncate-shorthand ──────────────────────────────────────────────

const TRUNCATE_BASES = new Set(["overflow-hidden", "text-ellipsis", "whitespace-nowrap"]);

export function checkPreferTruncateShorthand(
  text: string,
  filePath: string,
  options?: CustomRuleOptions,
): Diagnostic[] {
  const results: Diagnostic[] = [];
  for (const site of classSites(text, filePath, options)) {
    const scopes = new Map<string, Map<string, { index: number; className: string }>>();
    for (let i = 0; i < site.classes.length; i++) {
      const className = site.classes[i];
      const parsed = parseToken(className);
      if (parsed.negative || !TRUNCATE_BASES.has(parsed.base)) continue;
      const scope = `${parsed.variants}|${parsed.leadingImportant || parsed.trailingImportant ? "imp" : ""}`;
      let entries = scopes.get(scope);
      if (!entries) {
        entries = new Map();
        scopes.set(scope, entries);
      }
      if (!entries.has(parsed.base)) entries.set(parsed.base, { index: i, className });
    }

    for (const entries of scopes.values()) {
      if (![...TRUNCATE_BASES].every((base) => entries.has(base))) continue;
      const first = entries.get("overflow-hidden")!;
      const range = tokenRangeAt(site, first.index);
      const target = buildToken(parseToken(first.className), "truncate");
      results.push(
        diag(
          filePath,
          text,
          range?.[0] ?? site.offset,
          `These classes can be replaced with: \`${target}\``,
          "prefer-truncate-shorthand",
          options?.rootDir,
        ),
      );
    }
  }
  return results;
}

// ─── no-important-abuse ─────────────────────────────────────────────────────

export function checkNoImportantAbuse(
  text: string,
  filePath: string,
  options?: CustomRuleOptions,
): Diagnostic[] {
  const results: Diagnostic[] = [];
  const MAX_IMPORTANT = 2;
  for (const site of classSites(text, filePath, options)) {
    let count = 0;
    let firstIndex = -1;
    for (let i = 0; i < site.classes.length; i++) {
      const token = parseToken(site.classes[i]);
      if (!token.leadingImportant && !token.trailingImportant) continue;
      count++;
      if (firstIndex === -1) firstIndex = i;
    }
    if (count > MAX_IMPORTANT) {
      const range = firstIndex >= 0 ? tokenRangeAt(site, firstIndex) : null;
      results.push(
        diag(
          filePath,
          text,
          range?.[0] ?? site.offset,
          `Using \`!\` on ${count} utilities in one class list. Prefer CSS overrides via selectors.`,
          "no-important-abuse",
          options?.rootDir,
        ),
      );
    }
  }
  return results;
}

// ─── no-sr-only-display-conflict ────────────────────────────────────────────

const DISPLAY_CLASSES = new Set([
  "block",
  "inline",
  "inline-block",
  "flex",
  "inline-flex",
  "grid",
  "inline-grid",
  "table",
  "inline-table",
  "table-cell",
  "table-row",
  "flow-root",
  "contents",
  "list-item",
  "hidden",
]);

export function checkNoSrOnlyDisplayConflict(
  text: string,
  filePath: string,
  options?: CustomRuleOptions,
): Diagnostic[] {
  const results: Diagnostic[] = [];
  for (const site of classSites(text, filePath, options)) {
    type Scoped = {
      srOnly?: { index: number; className: string };
      displays: { index: number; className: string }[];
    };
    const scopes = new Map<string, Scoped>();
    for (let i = 0; i < site.classes.length; i++) {
      const className = site.classes[i];
      const parsed = parseToken(className);
      if (parsed.negative) continue;
      let scope = scopes.get(parsed.variants);
      if (!scope) {
        scope = { displays: [] };
        scopes.set(parsed.variants, scope);
      }
      if (parsed.base === "sr-only" && !scope.srOnly) {
        scope.srOnly = { index: i, className };
      } else if (DISPLAY_CLASSES.has(parsed.base)) {
        scope.displays.push({ index: i, className });
      }
    }

    for (const scope of scopes.values()) {
      if (!scope.srOnly) continue;
      for (const display of scope.displays) {
        const range = tokenRangeAt(site, display.index);
        const variantPrefix =
          parsedVariant(display.className) || parsedVariant(scope.srOnly.className);
        const message = variantPrefix
          ? `\`${scope.srOnly.className}\` combined with \`${display.className}\` will override the screen-reader behavior. Remove one of them.`
          : `\`sr-only\` combined with \`${display.className}\` will override the screen-reader behavior. Remove one of them.`;
        results.push(
          diag(
            filePath,
            text,
            range?.[0] ?? site.offset,
            message,
            "no-sr-only-display-conflict",
            options?.rootDir,
          ),
        );
      }
    }
  }
  return results;
}

function parsedVariant(className: string): string {
  return parseToken(className).variants;
}

// ─── consistent-negative-arbitrary-values ───────────────────────────────────

export function checkConsistentNegativeArbitraryValues(
  text: string,
  filePath: string,
  options?: CustomRuleOptions,
): Diagnostic[] {
  const results: Diagnostic[] = [];
  for (const site of classSites(text, filePath, options)) {
    for (let i = 0; i < site.classes.length; i++) {
      const className = site.classes[i];
      const token = parseToken(className);
      const match = /^(.+)-\[-(\d+(?:\.\d+)?)([a-z%]*)\]$/.exec(token.base);
      if (!match) continue;
      const [, utility, amount, unit] = match;
      if (utility.includes("[") || utility.includes("]")) continue;
      const targetBase = `${utility}-[${amount}${unit}]`;
      const targetToken = token.negative
        ? { ...token, base: targetBase }
        : { ...token, negative: true, base: targetBase };
      const target = buildToken(targetToken);
      const range = tokenRangeAt(site, i);
      results.push(
        diag(
          filePath,
          text,
          range?.[0] ?? site.offset,
          `Use \`${target}\` instead of \`${className}\` for consistency.`,
          "consistent-negative-arbitrary-values",
          options?.rootDir,
        ),
      );
    }
  }
  return results;
}

// ─── detect-conflicts-in-template-literals ─────────────────────────────────

export function checkDetectConflictsInTemplateLiterals(
  text: string,
  filePath: string,
  options?: CustomRuleOptions,
): Diagnostic[] {
  const results: Diagnostic[] = [];
  const cache = cacheFor(text, filePath, options);
  const sites = cache.templateSites(VARIANT_CLASS_FUNCTIONS);
  if (!sites) return results;

  for (const template of sites) {
    const occurrences = new Map<
      string,
      { part: number; index: number; className: string; range: [number, number] }[]
    >();
    for (let partIndex = 0; partIndex < template.parts.length; partIndex++) {
      const part = template.parts[partIndex];
      for (let i = 0; i < part.classes.length; i++) {
        const className = part.classes[i];
        const range = part.ranges[i];
        if (!range) continue;
        const key = classIdentity(className);
        const list = occurrences.get(key) ?? [];
        list.push({ part: partIndex, index: i, className, range });
        occurrences.set(key, list);
      }
    }

    for (const list of occurrences.values()) {
      if (list.length < 2) continue;
      const firstPart = list[0].part;
      const second = list.find((entry) => entry.part !== firstPart);
      if (!second) continue;
      results.push(
        diag(
          filePath,
          text,
          second.range[0],
          `Utility \`${second.className}\` appears in multiple parts of a template literal, which may cause conflicts.`,
          "detect-conflicts-in-template-literals",
          options?.rootDir,
        ),
      );
    }
  }
  return results;
}
