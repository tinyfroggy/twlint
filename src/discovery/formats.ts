import path from "node:path";

import { DEFAULT_CLASS_FUNCTIONS } from "../constants.js";

export type FormatKind = "css" | "markup" | "script" | "markdown" | "generic";

export type RelevanceOptions = {
  /**
   * Enabled rule ids. When provided, only marker categories needed by those
   * rules are searched (e.g. style-only files for `no-inline-styles`).
   */
  rules?: Iterable<string>;
  /** Alias for `rules` for callers passing resolved config metadata. */
  enabledRules?: Iterable<string>;
  /** Extra class-list helper names from configuration. */
  functions?: readonly string[];
  /** Configured extension names; unknown extensions use generic markers. */
  extensions?: readonly string[];
};

export type FormatDescriptor = {
  /** Lower-case extension including the leading dot, e.g. `.tsx`. */
  extension: string;
  kind: FormatKind;
  /** Language identifier consumed by the Tailwind language service. */
  languageId: string;
  /** Whether the JS/TS AST class-site extractor can parse this format. */
  supportsAst: boolean;
  /** Whether class-bearing markup can appear inside markdown code fences. */
  codeFences: boolean;
  /** Optional transform that masks prose while preserving offsets/newlines. */
  extractText?: (text: string) => string;
  /** True when the text may contain anything for the enabled rules. */
  relevant(text: string, options?: RelevanceOptions): boolean;
};

type MarkerProfile = {
  classes: boolean;
  style: boolean;
  color: boolean;
};

function escapeRegExp(value: string): string {
  return value.replace(/[.+^${}()|[\]\\]/g, "\\$&");
}

const CLASS_ATTRIBUTE_RE = /(?:^|[^A-Za-z0-9_-])(?:className|class)\s*=/;
const CLASS_DIRECTIVE_RE = /(?:^|[^A-Za-z0-9_-])class:/;
const STYLE_ATTRIBUTE_RE = /(?:^|[^A-Za-z0-9_-])style\s*=/;
const COLOR_ATTRIBUTE_RE =
  /(?:^|[^A-Za-z0-9_-])(?:fill|stroke|color|stop-color|flood-color|lighting-color|stopColor|floodColor|lightingColor)\s*=/;

function helperRegExp(extra: readonly string[] = []): RegExp {
  const names = [...new Set([...DEFAULT_CLASS_FUNCTIONS, ...extra])]
    .filter((name) => name.trim().length > 0)
    .map(escapeRegExp);
  if (names.length === 0) return /$a/;
  return new RegExp(`(?:^|[^A-Za-z0-9_$])(?:${names.join("|")})\\s*\\(`);
}

const DEFAULT_HELPER_RE = helperRegExp();
const helperRegExpCache = new Map<string, RegExp>();

function hasHelperCall(text: string, extra?: readonly string[]): boolean {
  if (!extra || extra.length === 0) return DEFAULT_HELPER_RE.test(text);
  const key = extra.join("\u0000");
  let re = helperRegExpCache.get(key);
  if (!re) {
    re = helperRegExp(extra);
    if (helperRegExpCache.size > 64) helperRegExpCache.clear();
    helperRegExpCache.set(key, re);
  }
  return re.test(text);
}

function hasClassMarkers(text: string, includeBareClassName: boolean): boolean {
  if (CLASS_ATTRIBUTE_RE.test(text) || CLASS_DIRECTIVE_RE.test(text)) return true;
  if (text.includes("@apply")) return true;
  if (text.includes("tw`") || text.includes("tw.")) return true;
  if (includeBareClassName && text.includes("className")) return true;
  return false;
}

function categoryNeeds(options?: RelevanceOptions): MarkerProfile {
  const rules = options?.rules ?? options?.enabledRules;
  if (!rules) return { classes: true, style: true, color: true };
  const list = [...rules];
  if (list.length === 0) return { classes: false, style: false, color: false };
  return {
    // Every rule except no-inline-styles consumes class lists/markup.
    classes: list.some((id) => id !== "no-inline-styles"),
    style: list.includes("no-inline-styles"),
    color: list.includes("no-raw-colors"),
  };
}

function matchesMarkers(
  text: string,
  kind: FormatKind,
  includeBareClassName: boolean,
  options?: RelevanceOptions,
): boolean {
  const needs = categoryNeeds(options);
  if (kind === "css") {
    return needs.classes && text.includes("@apply");
  }

  if (needs.classes) {
    if (hasClassMarkers(text, includeBareClassName)) return true;
    if (hasHelperCall(text, options?.functions)) return true;
  }
  if (needs.style && STYLE_ATTRIBUTE_RE.test(text)) return true;
  if (needs.color && COLOR_ATTRIBUTE_RE.test(text)) return true;
  return false;
}

function relevantFor(
  kind: FormatKind,
  includeBareClassName: boolean,
): FormatDescriptor["relevant"] {
  return (text, options) => matchesMarkers(text, kind, includeBareClassName, options);
}

/**
 * Mask Markdown prose while preserving offsets and newlines, keeping fenced
 * code blocks and raw HTML tags (where Tailwind classes normally appear).
 */
export function maskMarkdownProse(text: string): string {
  let out = "";
  let inFence = false;
  let fenceChar = "";
  let fenceLength = 0;
  let index = 0;

  while (index < text.length) {
    const newline = text.indexOf("\n", index);
    const lineEnd = newline === -1 ? text.length : newline;
    const line = text.slice(index, lineEnd);
    const lineNoCr = line.endsWith("\r") ? line.slice(0, -1) : line;
    const fenceMatch = /^\s*(`{3,}|~{3,})(.*)$/.exec(lineNoCr);

    let kept: string;
    if (inFence) {
      kept = line;
      if (
        fenceMatch &&
        fenceMatch[1]![0] === fenceChar &&
        fenceMatch[1]!.length >= fenceLength &&
        fenceMatch[2]!.trim().length === 0
      ) {
        inFence = false;
      }
    } else if (fenceMatch) {
      inFence = true;
      fenceChar = fenceMatch[1]![0]!;
      fenceLength = fenceMatch[1]!.length;
      kept = line;
    } else {
      // Outside a fence, keep raw HTML tags and mask the surrounding prose.
      let masked = line.replace(/[^\r]/g, " ");
      for (const match of line.matchAll(/<[^>]*>/g)) {
        const start = match.index ?? 0;
        const tag = match[0];
        masked = masked.slice(0, start) + tag + masked.slice(start + tag.length);
      }
      kept = masked;
    }

    out += kept;
    if (newline !== -1) out += "\n";
    index = lineEnd + 1;
  }

  return out;
}

function descriptor(
  extension: string,
  kind: FormatKind,
  languageId: string,
  extra: Partial<FormatDescriptor> = {},
): FormatDescriptor {
  const includeBareClassName = kind === "script";
  return {
    extension,
    kind,
    languageId,
    supportsAst: kind === "script",
    codeFences: false,
    ...extra,
    relevant: extra.relevant ?? relevantFor(kind, includeBareClassName),
  };
}

const MARKDOWN_DESCRIPTOR = descriptor(".md", "markdown", "markdown", {
  codeFences: true,
  extractText: maskMarkdownProse,
  relevant: (text, options) => matchesMarkers(maskMarkdownProse(text), "markdown", false, options),
});

export const FORMAT_DESCRIPTORS: readonly FormatDescriptor[] = [
  descriptor(".css", "css", "css"),
  descriptor(".html", "markup", "html"),
  descriptor(".htm", "markup", "html"),
  descriptor(".astro", "markup", "astro"),
  descriptor(".vue", "markup", "vue"),
  descriptor(".svelte", "markup", "svelte"),
  descriptor(".mdx", "markdown", "mdx", { codeFences: true }),
  MARKDOWN_DESCRIPTOR,
  descriptor(".js", "script", "javascript"),
  descriptor(".jsx", "script", "javascriptreact"),
  descriptor(".mjs", "script", "javascript"),
  descriptor(".cjs", "script", "javascript"),
  descriptor(".ts", "script", "typescript"),
  descriptor(".tsx", "script", "typescriptreact"),
  descriptor(".mts", "script", "typescript"),
  descriptor(".cts", "script", "typescript"),
  descriptor(".php", "generic", "php"),
  descriptor(".erb", "generic", "html"),
  descriptor(".twig", "generic", "twig"),
  descriptor(".hbs", "generic", "handlebars"),
  descriptor(".ejs", "generic", "html"),
  descriptor(".liquid", "generic", "liquid"),
] as const;

export const FORMAT_BY_EXTENSION: ReadonlyMap<string, FormatDescriptor> = new Map(
  FORMAT_DESCRIPTORS.map((format) => [format.extension, format]),
);

/** Resolve a descriptor from a filename or extension (case-insensitive). */
export function formatDescriptorFor(fileOrExtension: string): FormatDescriptor | undefined {
  const lower = fileOrExtension.toLowerCase();
  const extension =
    lower.startsWith(".") && !lower.slice(1).includes(".") ? lower : path.extname(lower);
  return FORMAT_BY_EXTENSION.get(extension);
}

/** Alias for `formatDescriptorFor`. */
export const getFormatDescriptor = formatDescriptorFor;

/** Known supported extension list, derived from the descriptor registry. */
export function knownFormatExtensions(): string[] {
  return FORMAT_DESCRIPTORS.map((format) => format.extension);
}

/** Generic relevance for extensions not in the registry (configured files). */
export function isRelevantText(text: string, options?: RelevanceOptions): boolean {
  return matchesMarkers(text, "generic", false, options);
}
