import path from "node:path";
import { TextDocument } from "../core/text-document.js";

import type { Diagnostic } from "../types.js";

type ClassList = {
  offset: number;
  classes: string[];
  ranges: [number, number][];
};

export type ShorthandOptions = {
  rootDir?: string;
  text?: string;
  cache?: ShorthandCache;
};

export type ShorthandCache = {
  results: Map<string, string[]>;
  limit: number;
};

export function createShorthandCache(limit = 500): ShorthandCache {
  return { results: new Map(), limit };
}

const defaultCaches = new WeakMap<object, ShorthandCache>();

function cacheFor(designSystem: unknown, provided?: ShorthandCache): ShorthandCache {
  if (provided) return provided;
  if (typeof designSystem === "object" && designSystem !== null) {
    let cached = defaultCaches.get(designSystem);
    if (!cached) {
      cached = createShorthandCache();
      defaultCaches.set(designSystem, cached);
    }
    return cached;
  }
  return createShorthandCache();
}

function cachedCollapse(cache: ShorthandCache, classes: string[]): string[] {
  const key = classes.join("\u0000");
  const hit = cache.results.get(key);
  if (hit) return hit;
  const collapsed = collapseShorthandClasses(classes);
  cache.results.set(key, collapsed);
  if (cache.results.size > cache.limit) {
    const oldest = cache.results.keys().next().value;
    if (oldest !== undefined) cache.results.delete(oldest);
  }
  return collapsed;
}

function splitVariantParts(name: string): string[] {
  const parts: string[] = [];
  let current = "";
  let bracketDepth = 0;
  for (const ch of name) {
    if (ch === "[") bracketDepth++;
    if (ch === "]" && bracketDepth > 0) bracketDepth--;
    if (ch === ":" && bracketDepth === 0) {
      parts.push(current);
      current = "";
      continue;
    }
    current += ch;
  }
  parts.push(current);
  return parts;
}

type Parsed = {
  variants: string;
  leading: boolean;
  trailing: boolean;
  negative: boolean;
  base: string;
  original: string;
};

function parseClass(raw: string): Parsed {
  let remaining = raw;
  let leading = false;
  if (remaining.startsWith("!")) {
    leading = true;
    remaining = remaining.slice(1);
  }
  const parts = splitVariantParts(remaining);
  const variants = parts.length > 1 ? parts.slice(0, -1).join(":") : "";
  remaining = parts[parts.length - 1];
  if (remaining.startsWith("!")) {
    leading = true;
    remaining = remaining.slice(1);
  }
  let trailing = false;
  if (remaining.length > 1 && remaining.endsWith("!")) {
    trailing = true;
    remaining = remaining.slice(0, -1);
  }
  const negative = remaining.startsWith("-");
  if (negative) remaining = remaining.slice(1);
  return { variants, leading, trailing, negative, base: remaining, original: raw };
}

function render(parsed: Parsed, base: string): string {
  const variants = parsed.variants ? `${parsed.variants}:` : "";
  const leading = parsed.leading ? "!" : "";
  const negative = parsed.negative ? "-" : "";
  const trailing = parsed.trailing ? "!" : "";
  return `${variants}${leading}${negative}${base}${trailing}`;
}

const SPACING_FAMILIES: { family: string; slot: string }[] = [];
function addSlots(family: string, slots: string[]): void {
  for (const slot of slots) SPACING_FAMILIES.push({ family, slot });
}

addSlots("padding", ["p", "px", "py", "pt", "pr", "pb", "pl", "ps", "pe"]);
addSlots("margin", ["m", "mx", "my", "mt", "mr", "mb", "ml", "ms", "me"]);
addSlots("scroll-m", [
  "scroll-m",
  "scroll-mx",
  "scroll-my",
  "scroll-mt",
  "scroll-mr",
  "scroll-mb",
  "scroll-ml",
]);
addSlots("scroll-p", [
  "scroll-p",
  "scroll-px",
  "scroll-py",
  "scroll-pt",
  "scroll-pr",
  "scroll-pb",
  "scroll-pl",
]);
addSlots("inset", ["inset", "inset-x", "inset-y", "top", "right", "bottom", "left"]);
addSlots("gap", ["gap", "gap-x", "gap-y"]);
addSlots("overflow", ["overflow", "overflow-x", "overflow-y"]);
addSlots("border", [
  "border",
  "border-x",
  "border-y",
  "border-t",
  "border-r",
  "border-b",
  "border-l",
]);
addSlots("size", ["size", "w", "h"]);
addSlots("rounded", [
  "rounded",
  "rounded-t",
  "rounded-r",
  "rounded-b",
  "rounded-l",
  "rounded-tl",
  "rounded-tr",
  "rounded-bl",
  "rounded-br",
  "rounded-ss",
  "rounded-se",
  "rounded-es",
  "rounded-ee",
]);

SPACING_FAMILIES.sort((a, b) => b.slot.length - a.slot.length);

type Entry = {
  index: number;
  parsed: Parsed;
  family: string;
  slot: string;
  value: string;
  scope: string;
};

function slotFor(base: string): { family: string; slot: string; value: string } | null {
  for (const def of SPACING_FAMILIES) {
    if (base === def.slot) return { family: def.family, slot: def.slot, value: "" };
    if (base.startsWith(`${def.slot}-`)) {
      return { family: def.family, slot: def.slot, value: base.slice(def.slot.length + 1) };
    }
  }
  return null;
}

function scopeOf(parsed: Parsed): string {
  return `${parsed.variants}|${parsed.leading}|${parsed.trailing}|${parsed.negative}`;
}

function pairRule(
  family: string,
  leftSlot: string,
  rightSlot: string,
  targetSlot: string,
): { family: string; leftSlot: string; rightSlot: string; targetSlot: string } {
  return { family, leftSlot, rightSlot, targetSlot };
}

const PAIR_RULES = [
  // padding/margin/scroll families
  ...(["padding", "margin", "scroll-m", "scroll-p"] as const).flatMap((family) => {
    const prefix = family === "padding" ? "p" : family === "margin" ? "m" : family;
    return [
      pairRule(family, `${prefix}t`, `${prefix}b`, `${prefix}y`),
      pairRule(family, `${prefix}l`, `${prefix}r`, `${prefix}x`),
      pairRule(family, `${prefix}x`, `${prefix}y`, prefix),
    ];
  }),
  pairRule("inset", "top", "bottom", "inset-y"),
  pairRule("inset", "left", "right", "inset-x"),
  pairRule("inset", "inset-x", "inset-y", "inset"),
  pairRule("gap", "gap-x", "gap-y", "gap"),
  pairRule("overflow", "overflow-x", "overflow-y", "overflow"),
  pairRule("border", "border-t", "border-b", "border-y"),
  pairRule("border", "border-l", "border-r", "border-x"),
  pairRule("border", "border-x", "border-y", "border"),
  pairRule("size", "w", "h", "size"),
  pairRule("rounded", "rounded-tl", "rounded-tr", "rounded-t"),
  pairRule("rounded", "rounded-bl", "rounded-br", "rounded-b"),
  pairRule("rounded", "rounded-tl", "rounded-bl", "rounded-l"),
  pairRule("rounded", "rounded-tr", "rounded-br", "rounded-r"),
  pairRule("rounded", "rounded-t", "rounded-b", "rounded"),
  pairRule("rounded", "rounded-l", "rounded-r", "rounded"),
  pairRule("rounded", "rounded-ss", "rounded-ee", "rounded"),
  pairRule("rounded", "rounded-se", "rounded-es", "rounded"),
];

function parseEntries(classes: string[]): Entry[] {
  const entries: Entry[] = [];
  for (let i = 0; i < classes.length; i++) {
    const parsed = parseClass(classes[i]);
    const slot = slotFor(parsed.base);
    if (!slot) continue;
    entries.push({
      index: i,
      parsed,
      family: slot.family,
      slot: slot.slot,
      value: slot.value,
      scope: scopeOf(parsed),
    });
  }
  return entries;
}

function collapseOnce(classes: string[]): { classes: string[]; changed: boolean } {
  const entries = parseEntries(classes);

  for (const rule of PAIR_RULES) {
    const grouped = new Map<string, Entry[]>();
    for (const entry of entries) {
      if (entry.family !== rule.family) continue;
      const key = `${entry.scope}|${entry.value}`;
      const list = grouped.get(key) ?? [];
      list.push(entry);
      grouped.set(key, list);
    }

    for (const group of grouped.values()) {
      const scope = group[0].scope;
      const left = group.find((entry) => entry.slot === rule.leftSlot);
      const right = group.find((entry) => entry.slot === rule.rightSlot);
      if (!left || !right || left.index === right.index) continue;

      // Do not collapse when the target (or another conflicting variant of it)
      // already exists in this scope; that is a CSS conflict, not a shorthand.
      const targetExists = entries.some(
        (entry) =>
          entry.family === rule.family && entry.scope === scope && entry.slot === rule.targetSlot,
      );
      if (targetExists) continue;

      const value = left.value;
      const targetBase = value === "" ? rule.targetSlot : `${rule.targetSlot}-${value}`;
      const targetToken = render(left.parsed, targetBase);
      const remove = new Set([left.index, right.index]);
      const insertAt = Math.min(left.index, right.index);
      const rebuilt: string[] = [];
      for (let i = 0; i < classes.length; i++) {
        if (i === insertAt) rebuilt.push(targetToken);
        if (!remove.has(i)) rebuilt.push(classes[i]);
      }
      return { classes: rebuilt, changed: true };
    }
  }

  return { classes, changed: false };
}

export function collapseShorthandClasses(classes: string[]): string[] {
  let current = [...classes];
  for (let pass = 0; pass < 8; pass++) {
    const { classes: next, changed } = collapseOnce(current);
    if (!changed) break;
    current = next;
  }
  return current;
}

function mightCollapse(classes: string[]): boolean {
  if (classes.length < 2) return false;
  const entries = parseEntries(classes);
  const seen = new Map<string, number>();
  for (const entry of entries) {
    const key = `${entry.scope}|${entry.family}`;
    const count = (seen.get(key) ?? 0) + 1;
    if (count >= 2) return true;
    seen.set(key, count);
  }
  return false;
}

const CLASS_PATTERNS = [
  /(?<![\w:.-])(?:className|class)\s*=\s*"([^"]*)"/g,
  /(?<![\w:.-])(?:className|class)\s*=\s*'([^']*)'/g,
  /(?<![\w:.-])(?:className|class)\s*=\s*\{\s*'([^']*)'\s*\}/g,
  /(?<![\w:.-])(?:className|class)\s*=\s*\{\s*"([^"]*)"\s*\}/g,
  /(?<![\w:.-])(?:className|class)\s*=\s*\{\s*`([^`$]*)`\s*\}/g,
  /(?<![\w:.-])class:list\s*=\s*"([^"]*)"/g,
  /(?<![\w:.-])class:list\s*=\s*'([^']*)'/g,
  /@apply\s+([^;]+)/g,
];

function extractClassLists(text: string): ClassList[] {
  const results: ClassList[] = [];
  const seen = new Set<string>();

  for (const pattern of CLASS_PATTERNS) {
    pattern.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = pattern.exec(text)) !== null) {
      const classStr = match[1];
      if (!classStr) continue;
      const trimmed = classStr.trim();
      if (!trimmed) continue;
      const eq = match[0].indexOf("=");
      const valueStartInMatch = match[0].indexOf(classStr, eq === -1 ? 0 : eq + 1);
      const valueStart = match.index + Math.max(valueStartInMatch, 0);
      const classes: string[] = [];
      const ranges: [number, number][] = [];
      const tokenRe = /\S+/g;
      let token: RegExpExecArray | null;
      while ((token = tokenRe.exec(classStr)) !== null) {
        classes.push(token[0]);
        const start = valueStart + token.index;
        ranges.push([start, start + token[0].length]);
      }
      if (classes.length < 2) continue;
      const key = `${match.index}|${ranges.map((range) => range.join(",")).join(";")}`;
      if (seen.has(key)) continue;
      seen.add(key);
      results.push({ offset: match.index, classes, ranges });
    }
  }

  return results.sort((a, b) => a.offset - b.offset);
}

export function getShorthandClassDiagnostics(
  designSystem: unknown,
  document: TextDocument,
  filePath: string,
  options?: ShorthandOptions,
): Diagnostic[] {
  const text = options?.text ?? document.getText();
  const classLists = extractClassLists(text);
  const diagnostics: Diagnostic[] = [];
  const cache = cacheFor(designSystem, options?.cache);
  const rootDir = options?.rootDir ?? process.cwd();

  for (const { offset, classes, ranges } of classLists) {
    if (!mightCollapse(classes)) continue;
    const canonicalized = cachedCollapse(cache, classes);

    if (canonicalized.length === 0) continue;
    if (canonicalized.length === classes.length && canonicalized.every((c, i) => c === classes[i]))
      continue;

    const origSet = new Set(classes);
    const canonSet = new Set(canonicalized);

    const removed = [...new Set(classes.filter((c) => !canonSet.has(c)))];
    const added = [...new Set(canonicalized.filter((c) => !origSet.has(c)))];
    if (added.length === 0) continue;

    const firstRemovedIndex = classes.findIndex((className) => !canonSet.has(className));
    const diagnosticOffset =
      firstRemovedIndex >= 0 ? (ranges[firstRemovedIndex]?.[0] ?? offset) : offset;
    const pos = document.positionAt(diagnosticOffset);

    if (removed.length > 0) {
      diagnostics.push({
        file: path.relative(rootDir, filePath),
        line: pos.line + 1,
        column: pos.character + 1,
        severity: "warning",
        rule: "shorthand-classes",
        message: formatShorthandMessage(removed, added),
        source: "tw",
      });
    }
  }

  return diagnostics;
}

function formatShorthandMessage(removed: string[], added: string[]): string {
  if (added.length === 0) {
    return `Remove \`${removed.join(" ")}\``;
  }

  if (removed.length === 1 && added.length === 1) {
    return `Replace \`${removed[0]}\` with \`${added[0]}\``;
  }

  return `Replace \`${removed.join(" ")}\` with ${added.map((c) => `\`${c}\``).join(", ")}`;
}
