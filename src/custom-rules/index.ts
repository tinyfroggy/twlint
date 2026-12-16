import { Diagnostic } from "../types.js";
import path from "node:path";
import {
  extractClassLists,
  extractClassAttributeValues,
  extractHelperClassLists,
  extractStringLiterals,
  extractElements,
  extractElementsWithClasses,
  extractApplyBlocks,
  stripVariants,
  parseClassName,
  VARIANT_CLASS_FUNCTIONS,
} from "./utils.js";
import {
  COLOR_ATTRIBUTES,
  isRawColorValue,
  splitColorUtility,
  splitPaletteClass,
} from "./color-data.js";
import { deprecatedReplacement, splitOpacityUtility } from "./deprecated-classes.js";
import { nearestColorTokens, parseColor, roleOf } from "./color-values.js";
import { collectJsClassSitesOrNull, isJsFile } from "./js-sites.js";

import { boundedEditDistance } from "../core/class-kind.js";
import type { ClassKind } from "../core/class-kind.js";
import type { Lab } from "./color-values.js";

/** A component-scoped exception, matched against the JSX tag name. */
export type NoRawColorsContract = {
  /** Regular expression the component name must match, e.g. `^Badge$`. */
  pattern: string;
  allow?: string[];
  deny?: string[];
  message?: string;
};

/** User-facing `no-raw-colors` configuration, mirroring shadcn's rule. */
export type NoRawColorsPolicy = {
  /** Class patterns that are allowed, e.g. `["*-amber-100"]`. */
  allow?: string[];
  /** Class patterns that are always reported, taking precedence over `allow`. */
  deny?: string[];
  /** Replaces the built-in message. Supports `{{className}}`, `{{file}}`, `{{tokens}}`, `{{suggestions}}`. */
  message?: string;
  /** Scan every string literal, not just recognized class sites. */
  scanAllStrings?: boolean;
  /** Component-scoped allow/deny/message, matched on the JSX tag name. */
  contracts?: NoRawColorsContract[];
  /** Extra functions whose arguments are class lists, e.g. `["customMerge"]`. */
  mergeFunctions?: string[];
  /** Extra functions whose object values are class lists, e.g. `["myVariants"]`. */
  variantFunctions?: string[];
};

export type CustomRuleOptions = {
  tailwindVersion?: 3 | 4;
  /**
   * Color token names (`--color-<name>`) the project declares. When present,
   * a palette class matching a declared token is allowed, and the rule can
   * point at the project's own colors. Supplied by the CLI; absent in the
   * plugin, which has no project context.
   */
  themeColors?: ReadonlySet<string>;
  /** Pixels per spacing unit from the project's `--spacing` token. */
  spacingBase?: number;
  /** Font-size pixels to `--text-*` token names declared by the project. */
  fontSizes?: ReadonlyMap<number, string>;
  /** Theme stylesheet, shown in messages so agents know where to add a token. */
  themeFile?: string;
  /** Resolve a color token name to a CSS color, e.g. `red-500` -> `oklch(...)`. */
  resolveColor?: (name: string) => string | null;
  /** Classify a class as a color utility, another utility, or an unknown color. */
  classifyClass?: (className: string) => ClassKind;
  /** User configuration for the `no-raw-colors` rule. */
  noRawColors?: NoRawColorsPolicy;
  /** User configuration for the `no-arbitrary-values` rule. */
  noArbitraryValues?: ClassPolicy;
  /** User configuration for the `no-restricted-classes` rule. */
  noRestrictedClasses?: ClassPolicy;
};

export type RuleCheck = (
  text: string,
  filePath: string,
  options?: CustomRuleOptions,
) => Diagnostic[];

function positionAtOffset(fileText: string, offset: number): { line: number; column: number } {
  const before = fileText.slice(0, offset);
  const lines = before.split("\n");
  return { line: lines.length, column: (lines.at(-1) ?? "").length + 1 };
}

function diag(
  filePath: string,
  fileText: string,
  offset: number,
  message: string,
  rule: string,
  fix?: { range: [number, number]; text: string },
  suggestions?: string[],
): Diagnostic {
  const pos = positionAtOffset(fileText, offset);
  return {
    file: path.relative(process.cwd(), filePath),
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

// ─── no-duplicate-utilities ─────────────────────────────────────────────────

function checkNoDuplicateUtilities(text: string, filePath: string): Diagnostic[] {
  const results: Diagnostic[] = [];
  for (const { offset, classes } of extractClassLists(text)) {
    const seen = new Map<string, number[]>();
    for (let i = 0; i < classes.length; i++) {
      const p = parseClassName(classes[i]);
      const key = p.variant + ":" + p.base;
      const existing = seen.get(key);
      if (existing) {
        existing.push(i);
      } else {
        seen.set(key, [i]);
      }
    }
    for (const [key, indices] of seen) {
      if (indices.length >= 2) {
        const colon = key.indexOf(":");
        const display = key.slice(colon + 1);
        results.push(
          diag(
            filePath,
            text,
            offset,
            `Duplicate utility \`${display}\` appears ${indices.length} times.`,
            "no-duplicate-utilities",
          ),
        );
      }
    }
  }
  return results;
}

// ─── prefer-truncate-shorthand ──────────────────────────────────────────────

function checkPreferTruncateShorthand(text: string, filePath: string): Diagnostic[] {
  const results: Diagnostic[] = [];
  for (const { offset, classes } of extractClassLists(text)) {
    const bases = new Set(classes.map((c) => stripVariants(c)));
    if (
      bases.has("overflow-hidden") &&
      bases.has("text-ellipsis") &&
      bases.has("whitespace-nowrap")
    ) {
      results.push(
        diag(
          filePath,
          text,
          offset,
          "These classes can be replaced with: `truncate`",
          "prefer-truncate-shorthand",
        ),
      );
    }
  }
  return results;
}

// ─── no-important-abuse ─────────────────────────────────────────────────────

function checkNoImportantAbuse(text: string, filePath: string): Diagnostic[] {
  const results: Diagnostic[] = [];
  const MAX_IMPORTANT = 2;
  for (const { offset, classes } of extractClassLists(text)) {
    const count = classes.filter((c) => c.startsWith("!")).length;
    if (count > MAX_IMPORTANT) {
      results.push(
        diag(
          filePath,
          text,
          offset,
          `Using \`!\` on ${count} utilities in one class list. Prefer CSS overrides via selectors.`,
          "no-important-abuse",
        ),
      );
    }
  }
  return results;
}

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

function checkNoSrOnlyDisplayConflict(text: string, filePath: string): Diagnostic[] {
  const results: Diagnostic[] = [];
  for (const { offset, classes } of extractClassLists(text)) {
    const bases = new Set(classes.map((c) => stripVariants(c)));
    if (bases.has("sr-only")) {
      for (const display of DISPLAY_CLASSES) {
        if (bases.has(display)) {
          results.push(
            diag(
              filePath,
              text,
              offset,
              `\`sr-only\` combined with \`${display}\` will override the screen-reader behavior. Remove one of them.`,
              "no-sr-only-display-conflict",
            ),
          );
        }
      }
    }
  }
  return results;
}

// ─── consistent-negative-arbitrary-values ───────────────────────────────────

function checkConsistentNegativeArbitraryValues(text: string, filePath: string): Diagnostic[] {
  const results: Diagnostic[] = [];
  const inlineNegRe = /([a-z-]+)-\[-(\d+[a-z]*)\]/g;
  for (const { offset, raw } of extractClassLists(text)) {
    let match: RegExpExecArray | null;
    while ((match = inlineNegRe.exec(raw)) !== null) {
      results.push(
        diag(
          filePath,
          text,
          offset,
          `Use \`-${match[1]}-[${match[2]}]\` instead of \`${match[1]}-[-${match[2]}]\` for consistency.`,
          "consistent-negative-arbitrary-values",
        ),
      );
    }
  }
  return results;
}

// ─── require-flex-for-flex-utilities ────────────────────────────────────────

const FLEX_DISPLAY_BASES = new Set(["flex", "inline-flex"]);

const FLEX_CONTAINER_CLASSES = [
  "flex-col",
  "flex-row",
  "flex-wrap",
  "flex-nowrap",
  "flex-col-reverse",
  "flex-row-reverse",
  "flex-wrap-reverse",
];

function checkRequireFlexForFlexUtilities(text: string, filePath: string): Diagnostic[] {
  const results: Diagnostic[] = [];

  for (const el of extractElementsWithClasses(text)) {
    if (el.isComponent) continue;

    const classes = el.classes.map((className) => parseClassName(className));
    const culprits = classes.filter((className) => FLEX_CONTAINER_CLASSES.includes(className.base));
    for (const culprit of culprits) {
      if (hasBaseInScope(classes, culprit.responsive, FLEX_DISPLAY_BASES)) continue;

      results.push(
        diag(
          filePath,
          text,
          el.offset,
          `\`${culprit.base}\` requires \`flex\` or \`inline-flex\` to have an effect.`,
          "require-flex-for-flex-utilities",
        ),
      );
    }
  }

  for (const { offset, classes } of extractApplyBlocks(text)) {
    const bases = new Set(classes.map((c) => stripVariants(c)));
    if (bases.has("flex") || bases.has("inline-flex")) continue;
    for (const fc of FLEX_CONTAINER_CLASSES) {
      if (bases.has(fc)) {
        results.push(
          diag(
            filePath,
            text,
            offset,
            `\`${fc}\` requires \`flex\` or \`inline-flex\` to have an effect.`,
            "require-flex-for-flex-utilities",
          ),
        );
        break;
      }
    }
  }

  return results;
}

// ─── prefer-theme-scale ─────────────────────────────────────────────────────

/** Tailwind's default spacing unit in pixels, used when no `--spacing` is set. */
const DEFAULT_SPACING_BASE = 4;

/** Convert an arbitrary value + unit to a Tailwind spacing-scale index. */
function toScaleValue(value: number, unit: string, base = DEFAULT_SPACING_BASE): number {
  return unit === "px" ? value / base : (value * 16) / base;
}

/**
 * The default Tailwind v3 spacing scale. v3 only ships these named steps, so
 * values that resolve off the scale (e.g. `w-[350px]` -> `w-87.5`) have no
 * valid v3 shorthand even though v4 accepts them.
 */
const V3_SPACING_SCALE = new Set([
  0, 0.5, 1, 1.5, 2, 2.5, 3, 3.5, 4, 5, 6, 7, 8, 9, 10, 11, 12, 14, 16, 20, 24, 28, 32, 36, 40, 44,
  48, 52, 56, 60, 64, 72, 80, 96,
]);

function isV3SpacingValue(value: number, unit: string): boolean {
  if (unit === "px" && value === 1) {
    return true;
  }
  return V3_SPACING_SCALE.has(toScaleValue(value, unit));
}

const SPACING_UTILITIES =
  /^(?:m[trblxyse]?|p[trblxyse]?|gap(?:-[xy])?|space-[xy]|scroll-m[trblxyse]?|scroll-p[trblxyse]?|w|min-w|max-w|h|min-h|max-h|size|basis|inset(?:-[xy])?|start|end|top|right|bottom|left|translate-[xy]|indent)$/;

const DEFAULT_FONT_SIZE_TOKENS = [
  { pixels: 12, name: "xs" },
  { pixels: 14, name: "sm" },
  { pixels: 16, name: "base" },
  { pixels: 18, name: "lg" },
  { pixels: 20, name: "xl" },
  { pixels: 24, name: "2xl" },
  { pixels: 30, name: "3xl" },
  { pixels: 36, name: "4xl" },
  { pixels: 48, name: "5xl" },
  { pixels: 60, name: "6xl" },
  { pixels: 72, name: "7xl" },
  { pixels: 96, name: "8xl" },
  { pixels: 128, name: "9xl" },
] as const;

function toPixels(value: number, unit: string): number | undefined {
  if (unit === "px") return value;
  if (unit === "rem") return value * 16;
  return undefined;
}

function nearestFontSize(pixels: number, declared?: ReadonlyMap<number, string>) {
  const custom = declared?.get(pixels);
  if (custom !== undefined) return { pixels, name: custom, custom: true };

  const nearest = DEFAULT_FONT_SIZE_TOKENS.reduce((nearest, token) =>
    Math.abs(token.pixels - pixels) <= Math.abs(nearest.pixels - pixels) ? token : nearest,
  );
  return { ...nearest, custom: false };
}

function checkPreferThemeScale(
  text: string,
  filePath: string,
  options?: CustomRuleOptions,
): Diagnostic[] {
  const version = options?.tailwindVersion ?? 4;
  const results: Diagnostic[] = [];
  const arbitraryValueRe = /^([a-z-]+)-\[(\d+(?:\.\d+)?)(px|rem|em|pt|pc|mm|cm)\]$/;
  for (const { offset, classes } of extractClassLists(text)) {
    for (const className of classes) {
      const base = parseClassName(className).base;
      const match = arbitraryValueRe.exec(base);
      if (!match) continue;

      const utility = match[1];
      const value = Number(match[2]);
      const unit = match[3];
      const valueWithUnit = `${match[2]}${unit}`;
      const arbitraryClass = `${utility}-[${valueWithUnit}]`;

      if (utility === "text") {
        const pixels = toPixels(value, unit);
        const nearest =
          pixels === undefined ? undefined : nearestFontSize(pixels, options?.fontSizes);
        const difference =
          nearest === undefined || pixels === undefined ? undefined : nearest.pixels - pixels;

        if (nearest !== undefined && difference === 0) {
          results.push(
            diag(
              filePath,
              text,
              offset,
              `\`${arbitraryClass}\` matches ${nearest.custom ? "project" : "built-in"} \`text-${nearest.name}\` (${nearest.pixels}px). Use \`text-${nearest.name}\`.`,
              "prefer-theme-scale",
            ),
          );
          continue;
        }

        if (version === 3) continue;

        const customName = pixels === undefined ? "custom" : String(pixels).replace(".", "_");
        const message =
          nearest !== undefined && difference !== undefined
            ? `\`${arbitraryClass}\`: nearest is \`text-${nearest.name}\` (${nearest.pixels}px, ${Math.abs(difference)}px ${difference > 0 ? "larger" : "smaller"}). Exact: add \`@theme { --text-${customName}: ${valueWithUnit}; }\` to global CSS; use \`text-${customName}\`.`
            : `No built-in token for \`${arbitraryClass}\`. Add \`@theme { --text-${customName}: ${valueWithUnit}; }\` to global CSS; use \`text-${customName}\`.`;
        results.push(diag(filePath, text, offset, message, "prefer-theme-scale"));
        continue;
      }

      if (!SPACING_UTILITIES.test(utility)) continue;
      if (unit !== "px" && unit !== "rem") continue;
      if (version === 3 && !isV3SpacingValue(value, unit)) continue;

      const themeVal =
        version === 3 && unit === "px" && value === 1
          ? "px"
          : toScaleValue(value, unit, options?.spacingBase);
      results.push(
        diag(
          filePath,
          text,
          offset,
          `Prefer Tailwind's spacing scale over \`${arbitraryClass}\`. Use \`${utility}-${themeVal}\` instead.`,
          "prefer-theme-scale",
        ),
      );
    }
  }
  return results;
}

// ─── no-magic-spacing ───────────────────────────────────────────────────────

function checkNoMagicSpacing(
  text: string,
  filePath: string,
  options?: CustomRuleOptions,
): Diagnostic[] {
  const version = options?.tailwindVersion ?? 4;
  const results: Diagnostic[] = [];
  const spacingRe =
    /(?:^|\s)((?:m|p|gap|space-[xy]|scroll-m|scroll-p)[a-z]?)-\[(\d+(?:\.\d+)?)(px|rem)\]/g;
  for (const { offset, raw } of extractClassLists(text)) {
    let match: RegExpExecArray | null;
    while ((match = spacingRe.exec(raw)) !== null) {
      const value = Number(match[2]);
      const unit = match[3];
      const scaleValue = toScaleValue(value, unit, options?.spacingBase);
      if (Number.isInteger(scaleValue)) continue;
      if (version === 3 && !isV3SpacingValue(value, unit)) continue;

      const arbitraryClass = `${match[1]}-[${value}${unit}]`;
      const suggestion =
        version === 3 && unit === "px" && value === 1
          ? `${match[1]}-px`
          : `${match[1]}-${scaleValue}`;
      results.push(
        diag(
          filePath,
          text,
          offset,
          `Class \`${arbitraryClass}\` can be written as \`${suggestion}\`.`,
          "no-magic-spacing",
        ),
      );
    }
  }
  return results;
}

// ─── detect-conflicts-in-template-literals ─────────────────────────────────

function checkDetectConflictsInTemplateLiterals(text: string, filePath: string): Diagnostic[] {
  const results: Diagnostic[] = [];
  const templateRe = /className\s*=\s*\{`([^`]*)`\}/g;
  let match: RegExpExecArray | null;
  while ((match = templateRe.exec(text)) !== null) {
    const template = match[1];
    const parts: string[][] = [];
    let current: string[] = [];
    let depth = 0;
    let word = "";
    for (let i = 0; i < template.length; i++) {
      const ch = template[i];
      if (ch === "$" && template[i + 1] === "{") {
        if (word) {
          current.push(...word.split(/\s+/).filter(Boolean));
          word = "";
        }
        parts.push(current);
        current = [];
        i++;
        depth = 1;
        while (depth > 0 && i < template.length) {
          i++;
          if (template[i] === "{") depth++;
          if (template[i] === "}") depth--;
        }
        continue;
      }
      word += ch;
    }
    if (word) current.push(...word.split(/\s+/).filter(Boolean));
    parts.push(current);

    const allBases = new Map<string, number[]>();
    let idx = 0;
    for (const part of parts) {
      for (const c of part) {
        const base = stripVariants(c);
        const existing = allBases.get(base);
        if (existing) {
          existing.push(idx);
        } else {
          allBases.set(base, [idx]);
        }
        idx++;
      }
    }
    for (const [base, indices] of allBases) {
      if (indices.length >= 2) {
        results.push(
          diag(
            filePath,
            text,
            match.index,
            `Utility \`${base}\` appears in multiple parts of a template literal, which may cause conflicts.`,
            "detect-conflicts-in-template-literals",
          ),
        );
      }
    }
  }
  return results;
}

// ─── no-raw-colors ──────────────────────────────────────────────────────────

/** Color keywords that name a color without being a raw palette color. */
const ALLOWED_COLOR_KEYWORDS = new Set(["white", "black", "transparent", "current", "inherit"]);

/** Rebuild a class around a new base, keeping variants, `!`, and `-`. */
function withBase(original: string, newBase: string): string {
  const parsed = parseClassName(original);
  const prefix = parsed.variants.length > 0 ? `${parsed.variants.join(":")}:` : "";
  const bang = parsed.important ? "!" : "";
  const negative = parsed.negative ? "-" : "";
  return `${prefix}${bang}${negative}${newBase}`;
}

type ClassSiteLike = { offset: number; ranges?: Map<string, [number, number]> };

/** Source range of a class token, preferring the AST resolver's range. */
function tokenRange(text: string, site: ClassSiteLike, className: string): [number, number] | null {
  const direct = site.ranges?.get(className);
  if (direct) return direct;

  const at = text.indexOf(className, site.offset);
  return at === -1 ? null : [at, at + className.length];
}

function compilePatterns(patterns?: string[]): RegExp[] {
  return (patterns ?? []).map((pattern) => {
    const source = pattern
      .replace(/[.+^${}()|[\]\\]/g, "\\$&")
      .replace(/\*/g, ".*")
      .replace(/\?/g, ".");
    return new RegExp(`^${source}$`);
  });
}

function matchesAny(patterns: RegExp[], token: string): boolean {
  return patterns.some((pattern) => pattern.test(token));
}

type CompiledContract = {
  match: RegExp;
  allow: RegExp[];
  deny: RegExp[];
  message?: string;
};

function compileContracts(contracts?: NoRawColorsContract[]): CompiledContract[] {
  return (contracts ?? []).flatMap((contract) => {
    try {
      return [
        {
          match: new RegExp(contract.pattern),
          allow: compilePatterns(contract.allow),
          deny: compilePatterns(contract.deny),
          message: contract.message,
        },
      ];
    } catch {
      // An invalid pattern is ignored rather than failing the whole rule.
      return [];
    }
  });
}

function applyMessage(template: string, data: Record<string, string>): string {
  return template.replace(/\{\{(\w+)\}\}/g, (_, key: string) => data[key] ?? "");
}

/** Placeholder values for a custom `message`. */
function messageData(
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

/**
 * `allow`/`deny`: deny wins over allow, and deny alone means only the named
 * classes are checked.
 */
function policyAllows(token: string, allow: RegExp[], deny: RegExp[]): boolean {
  if (matchesAny(deny, token)) return false;
  if (matchesAny(allow, token)) return true;
  return deny.length > 0 && allow.length === 0;
}

function formatTokenList(colors: ReadonlySet<string>, limit = 12): string {
  const names = [...colors].sort();
  const shown = names
    .slice(0, limit)
    .map((name) => `\`${name}\``)
    .join(", ");
  return names.length <= limit ? shown : `${shown} (+${names.length - limit} more)`;
}

/** Theme tokens that parse to a color, for nearest-color suggestions. */
const colorValueCache = new WeakMap<ReadonlySet<string>, Map<string, Lab>>();

function themeColorValues(options?: CustomRuleOptions): Map<string, Lab> {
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

/**
 * True when a class is a color utility whose value is not a declared theme
 * color and is not a built-in palette color. The CLI uses this both to report
 * the token and to let `no-unknown-classes` leave it to this rule.
 */
export function isUndeclaredColorToken(token: string, options?: CustomRuleOptions): boolean {
  const colors = options?.themeColors;
  if (!colors || colors.size === 0 || !options?.classifyClass) return false;

  let base = parseClassName(token).base;
  if (base.endsWith("!")) base = base.slice(0, -1);
  if (base.includes("[") || base.includes("(")) return false;
  if (splitPaletteClass(base)) return false;

  const utility = splitColorUtility(base);
  if (!utility) return false;
  if (ALLOWED_COLOR_KEYWORDS.has(utility.value)) return false;
  if (colors.has(utility.value)) return false;

  return options.classifyClass(base) === "unknown-color";
}

function didYouMean(value: string, names: ReadonlySet<string>): string | null {
  const maxDistance = Math.max(1, Math.min(3, Math.floor(value.length / 3) + 1));
  let best: string | null = null;
  let bestDistance = maxDistance + 1;

  for (const name of names) {
    if (Math.abs(name.length - value.length) >= bestDistance) continue;

    const distance = boundedEditDistance(value, name, bestDistance - 1);
    if (distance < bestDistance) {
      best = name;
      bestDistance = distance;
    }
  }

  return best !== null && bestDistance <= maxDistance ? best : null;
}

function rawColorMessage(
  className: string,
  prefix: string,
  replacements: string[],
  options?: CustomRuleOptions,
): string {
  const tokens = options?.themeColors;
  const target = options?.themeFile ? `\`${options.themeFile}\`` : "global CSS";
  const declare = `or declare one with \`@theme { --color-custom: <value>; }\` in ${target} and use \`${prefix}-custom\`.`;

  if (replacements.length > 0) {
    const list = replacements.map((replacement) => `\`${replacement}\``).join(" or ");
    return `\`${className}\` uses a raw Tailwind palette color. Use ${list}, ${declare}`;
  }
  if (tokens && tokens.size > 0) {
    return `\`${className}\` uses a raw Tailwind palette color. Use one of: ${formatTokenList(tokens)}, ${declare}`;
  }
  return `\`${className}\` uses a raw Tailwind palette color. Use a theme color token, ${declare}`;
}

function undeclaredMessage(
  className: string,
  suggestion: string | undefined,
  options?: CustomRuleOptions,
): string {
  const tokens = options?.themeColors ?? new Set<string>();
  const target = options?.themeFile ? `\`${options.themeFile}\`` : "global CSS";
  const list = formatTokenList(tokens);
  const add = `To add a color, declare \`@theme { --color-<name>: <value>; }\` in ${target} first.`;

  if (suggestion) {
    return `\`${className}\` is not a declared theme color. Did you mean \`${suggestion}\`? Declared colors: ${list}. ${add}`;
  }
  return `\`${className}\` is not a declared theme color. Use one of: ${list}, or ${add.charAt(0).toLowerCase()}${add.slice(1)}`;
}

function paletteReplacements(
  className: string,
  palette: ReturnType<typeof splitPaletteClass> & object,
  values: Map<string, Lab>,
  options?: CustomRuleOptions,
): string[] {
  if (values.size === 0 || !options?.resolveColor) return [];

  const raw = options.resolveColor(palette.color);
  const lab = raw ? parseColor(raw) : null;
  if (!lab) return [];

  return nearestColorTokens(lab, values, roleOf(palette.prefix)).map((name) =>
    withBase(className, `${palette.prefix}-${name}${palette.opacity}`),
  );
}

/** JS/TS files use the AST resolver; other files use text extraction. */
function collectClassLists(
  text: string,
  filePath: string,
  functions: Set<string>,
): ReturnType<typeof extractClassLists> {
  if (isJsFile(filePath)) {
    const sites = collectJsClassSitesOrNull(text, functions);
    // A clean parse with no sites means there is nothing to lint: do not fall
    // back to text extraction, which would read HTML inside string literals.
    if (sites !== null) return sites;
  }
  return [...extractClassLists(text), ...extractHelperClassLists(text, functions)];
}

function checkNoRawColors(
  text: string,
  filePath: string,
  options?: CustomRuleOptions,
): Diagnostic[] {
  const results: Diagnostic[] = [];
  const themeColors = options?.themeColors;
  const policy = options?.noRawColors;
  const baseAllow = compilePatterns(policy?.allow);
  const baseDeny = compilePatterns(policy?.deny);
  const contracts = compileContracts(policy?.contracts);
  const values = themeColorValues(options);
  const functions = new Set(VARIANT_CLASS_FUNCTIONS);
  for (const name of policy?.mergeFunctions ?? []) functions.add(name);
  for (const name of policy?.variantFunctions ?? []) functions.add(name);

  const classLists = policy?.scanAllStrings
    ? extractStringLiterals(text)
    : collectClassLists(text, filePath, functions);

  for (const site of classLists) {
    const component = (site as { component?: string }).component;
    const contract = component ? contracts.find((entry) => entry.match.test(component)) : undefined;
    const allow = contract ? [...baseAllow, ...contract.allow] : baseAllow;
    const deny = contract ? [...baseDeny, ...contract.deny] : baseDeny;
    const message = contract?.message ?? policy?.message;

    for (const className of site.classes) {
      let base = parseClassName(className).base;
      if (base.endsWith("!")) base = base.slice(0, -1);
      if (base.includes("[") || base.includes("(")) continue;
      if (policyAllows(className, allow, deny)) continue;

      const palette = splitPaletteClass(base);
      if (palette) {
        if (themeColors?.has(palette.color)) continue;
        const replacements = paletteReplacements(className, palette, values, options);
        const range = tokenRange(text, site, className);
        const fix = range && replacements[0] ? { range, text: replacements[0] } : undefined;
        const text2 =
          message !== undefined
            ? applyMessage(message, messageData(className, options, replacements))
            : rawColorMessage(className, palette.prefix, replacements, options);
        results.push(
          diag(
            filePath,
            text,
            range?.[0] ?? site.offset,
            text2,
            "no-raw-colors",
            fix,
            replacements.length > 1 ? replacements.slice(1) : undefined,
          ),
        );
        continue;
      }

      if (!isUndeclaredColorToken(className, options)) continue;
      const utility = splitColorUtility(base);
      if (!utility) continue;

      const suggestionName = themeColors ? didYouMean(utility.value, themeColors) : null;
      const suggestion = suggestionName
        ? withBase(className, `${utility.prefix}-${suggestionName}${utility.opacity}`)
        : undefined;
      const range = tokenRange(text, site, className);
      const fix = range && suggestion ? { range, text: suggestion } : undefined;
      const text2 =
        message !== undefined
          ? applyMessage(message, messageData(className, options, suggestion ? [suggestion] : []))
          : undeclaredMessage(className, suggestion, options);
      results.push(diag(filePath, text, range?.[0] ?? site.offset, text2, "no-raw-colors", fix));
    }
  }

  results.push(...checkRawColorAttributes(text, filePath, options, values));
  return results;
}

/** Literal values on SVG/JSX color attributes such as `fill="#ec4899"`. */
function checkRawColorAttributes(
  text: string,
  filePath: string,
  options?: CustomRuleOptions,
  values: Map<string, Lab> = new Map(),
): Diagnostic[] {
  const results: Diagnostic[] = [];

  for (const element of extractElements(text)) {
    // On a component, `color="red"` is an enum prop, not a literal color.
    if (!/^[a-z]/.test(element.tag)) continue;

    for (const [name, rawValue] of Object.entries(element.attrs)) {
      if (!COLOR_ATTRIBUTES.has(name)) continue;

      const value = literalAttributeValue(rawValue);
      if (value === null || !isRawColorValue(value)) continue;

      const lab = values.size > 0 ? parseColor(value) : null;
      const [token] = lab ? nearestColorTokens(lab, values, "text", 1) : [];
      const source = `${name}="${value}"`;
      const replacement = token ? [`var(--color-${token})`] : [];

      const message =
        options?.noRawColors?.message !== undefined
          ? applyMessage(options.noRawColors.message, messageData(source, options, replacement))
          : token
            ? `\`${source}\` hardcodes a color. Use \`currentColor\` with a text color class, or the nearest theme token: \`var(--color-${token})\`.`
            : `\`${source}\` hardcodes a color. Use \`currentColor\` with a text color class, or reference a theme token with \`var(--color-<name>)\`.`;

      const at = text.indexOf(value, element.offset);
      const range: [number, number] | null = at === -1 ? null : [at, at + value.length];
      // Only autofix to a real theme token. `currentColor` is a hint in the
      // message, not a safe rewrite: it silently changes rendered colors.
      const fix = range && token ? { range, text: `var(--color-${token})` } : undefined;

      results.push(
        diag(filePath, text, range?.[0] ?? element.offset, message, "no-raw-colors", fix),
      );
    }
  }

  return results;
}

/** Unwrap a JSX expression container and its quotes around a literal. */
function literalAttributeValue(raw: string): string | null {
  let value = raw.trim();
  if (value.startsWith("{")) value = value.slice(1);
  if (value.endsWith("}")) value = value.slice(0, -1);
  value = value.trim();

  const quoted =
    (value.startsWith('"') && value.endsWith('"')) ||
    (value.startsWith("'") && value.endsWith("'"));
  if (quoted && value.length >= 2) value = value.slice(1, -1);

  return value.length > 0 ? value : null;
}

// ─── prefer-design-tokens ───────────────────────────────────────────────────

function checkPreferDesignTokens(text: string, filePath: string): Diagnostic[] {
  const results: Diagnostic[] = [];
  const colorHexRe = /(?:^|\s)([a-z-]+)-\[#([0-9a-fA-F]{3,8})\]/g;
  for (const { offset, raw } of extractClassLists(text)) {
    let match: RegExpExecArray | null;
    while ((match = colorHexRe.exec(raw)) !== null) {
      const utility = match[1];
      const color = `#${match[2]}`;
      results.push(
        diag(
          filePath,
          text,
          offset,
          `For \`${match[0].trim()}\`, add \`@theme { --color-custom: ${color}; }\` to global CSS; use \`${utility}-custom\`. Rename \`custom\` for its role.`,
          "prefer-design-tokens",
        ),
      );
    }
  }
  return results;
}

/**
 * Named registry of the built-in custom rules. The CLI runs every entry
 * through `runCustomRules`; the ESLint/Oxlint plugin exposes each entry as
 * its own rule module.
 */
// ─── shared helpers for the newer rules ────────────────────────────────────

/** A class policy shared by `no-arbitrary-values` and `no-restricted-classes`. */
export type ClassPolicy = {
  /** Class patterns that this rule leaves alone, e.g. `["bg-[url(*)]"]`. */
  allow?: string[];
  /** Class patterns that are always reported, taking precedence over `allow`. */
  deny?: string[];
  /** Replaces the built-in message. Supports `{{className}}` and `{{file}}`. */
  message?: string;
};

type ParsedToken = {
  variants: string;
  base: string;
  leadingImportant: boolean;
  trailingImportant: boolean;
  negative: boolean;
};

function parseToken(className: string): ParsedToken {
  const parsed = parseClassName(className);
  let base = parsed.base;
  const trailingImportant = base.endsWith("!");
  if (trailingImportant) base = base.slice(0, -1);

  return {
    variants: parsed.variant,
    base,
    leadingImportant: parsed.important,
    trailingImportant,
    negative: parsed.negative,
  };
}

/** Rebuild a class from a parsed token, preserving variants and `!`. */
function buildToken(token: ParsedToken, base = token.base): string {
  const variants = token.variants ? `${token.variants}:` : "";
  const leading = token.leadingImportant ? "!" : "";
  const negative = token.negative ? "-" : "";
  const trailing = token.trailingImportant ? "!" : "";
  return `${variants}${leading}${negative}${base}${trailing}`;
}

/** Class sites using the AST resolver for JS/TS and text extraction elsewhere. */
function classSites(text: string, filePath: string): ReturnType<typeof extractClassLists> {
  return collectClassLists(text, filePath, VARIANT_CLASS_FUNCTIONS);
}

type ClassReplacement = { range: [number, number]; text: string };

/**
 * Rebuild one class site after replacing `at` with `additions` and dropping
 * `removals`. Returns `null` unless the tokens are a simple whitespace-
 * separated run, so a fix can never rewrite code it does not understand.
 */
function replaceSiteClasses(
  text: string,
  site: ReturnType<typeof extractClassLists>[number],
  at: string,
  additions: string[],
  removals: Set<string>,
): ClassReplacement | null {
  if (new Set(site.classes).size !== site.classes.length) return null;

  const ranges: [number, number][] = [];
  for (const token of site.classes) {
    const range = tokenRange(text, site, token);
    if (!range) return null;
    ranges.push(range);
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
  let inserted = false;
  for (const token of site.classes) {
    if (token === at) {
      next.push(...additions);
      inserted = true;
    }
    if (!removals.has(token)) next.push(token);
  }
  if (!inserted) next.push(...additions);

  const replacement = next.join(" ");
  if (replacement === text.slice(start, end)) return null;
  return { range: [start, end], text: replacement };
}

// ─── no-deprecated-classes ─────────────────────────────────────────────────

function checkNoDeprecatedClasses(
  text: string,
  filePath: string,
  options?: CustomRuleOptions,
): Diagnostic[] {
  if (options?.tailwindVersion === 3) return [];

  const results: Diagnostic[] = [];
  for (const site of classSites(text, filePath)) {
    for (const className of site.classes) {
      const token = parseToken(className);
      if (token.negative) continue;

      const replacement = deprecatedReplacement(token.base);
      if (!replacement) continue;

      const range = tokenRange(text, site, className);
      const newName = buildToken(token, replacement);
      results.push(
        diag(
          filePath,
          text,
          range?.[0] ?? site.offset,
          `\`${className}\` is deprecated in Tailwind CSS v4. Use \`${newName}\` instead.`,
          "no-deprecated-classes",
          range ? { range, text: newName } : undefined,
        ),
      );
    }
  }
  return results;
}

// ─── prefer-shorthand-spacing ──────────────────────────────────────────────

type ShorthandGroup = {
  prefixes: string[];
  shorthand: string;
  v4Only?: boolean;
  /** Optional guard for values that have no shorthand equivalent. */
  validValue?: (value: string) => boolean;
};

const SHORTHAND_GROUPS: ShorthandGroup[] = [
  { prefixes: ["px", "py"], shorthand: "p" },
  { prefixes: ["mx", "my"], shorthand: "m" },
  { prefixes: ["gap-x", "gap-y"], shorthand: "gap" },
  { prefixes: ["inset-x", "inset-y"], shorthand: "inset" },
  { prefixes: ["overflow-x", "overflow-y"], shorthand: "overflow" },
  { prefixes: ["scroll-mx", "scroll-my"], shorthand: "scroll-m" },
  { prefixes: ["scroll-px", "scroll-py"], shorthand: "scroll-p" },
  { prefixes: ["border-x", "border-y"], shorthand: "border" },
  {
    prefixes: ["w", "h"],
    shorthand: "size",
    v4Only: true,
    validValue: (value) => /^\d+(?:\.\d+)?$|^\d+\/\d+$|^\[.+\]$/.test(value),
  },
  { prefixes: ["top", "right", "bottom", "left"], shorthand: "inset" },
];

function shorthandValue(base: string, prefix: string): string | null {
  if (base === prefix) return "";
  if (base.startsWith(`${prefix}-`)) return base.slice(prefix.length + 1);
  return null;
}

function checkPreferShorthandSpacing(
  text: string,
  filePath: string,
  options?: CustomRuleOptions,
): Diagnostic[] {
  const version = options?.tailwindVersion ?? 4;
  const results: Diagnostic[] = [];

  for (const site of classSites(text, filePath)) {
    const parsed = site.classes.map((className) => ({ className, token: parseToken(className) }));

    for (const group of SHORTHAND_GROUPS) {
      if (group.v4Only && version === 3) continue;

      const byScope = new Map<
        string,
        Map<string, { className: string; token: ParsedToken; value: string }[]>
      >();

      for (const item of parsed) {
        const scope = [
          item.token.variants,
          item.token.leadingImportant,
          item.token.trailingImportant,
          item.token.negative,
        ].join("|");

        for (const prefix of group.prefixes) {
          const value = shorthandValue(item.token.base, prefix);
          if (value === null) continue;
          if (group.validValue && !group.validValue(value)) continue;

          let entry = byScope.get(scope);
          if (!entry) {
            entry = new Map();
            byScope.set(scope, entry);
          }
          const list = entry.get(prefix) ?? [];
          list.push({ ...item, value });
          entry.set(prefix, list);
        }
      }

      for (const entry of byScope.values()) {
        const matches = group.prefixes.map((prefix) => entry.get(prefix) ?? []);
        if (matches.some((list) => list.length !== 1)) continue;

        const selected = matches.map((list) => list[0]);
        const values = new Set(selected.map((item) => item.value));
        if (values.size !== 1) continue;

        const value = selected[0].value;
        const targetBase = value === "" ? group.shorthand : `${group.shorthand}-${value}`;
        const first = selected[0];
        const target = buildToken(first.token, targetBase);

        const alreadyPresent = site.classes.some((className) => {
          const token = parseToken(className);
          return token.base === targetBase && token.variants === first.token.variants;
        });
        if (alreadyPresent) continue;

        // A different value in the same group means collapsing would change
        // which utility wins, so leave that class list alone.
        const conflicting = site.classes.some((className) => {
          const token = parseToken(className);
          if (
            group.prefixes.some(
              (prefix) => token.base === prefix || token.base.startsWith(`${prefix}-`),
            )
          ) {
            return false;
          }
          return token.base === group.shorthand || token.base.startsWith(`${group.shorthand}-`);
        });
        if (conflicting) continue;

        const range = tokenRange(text, site, first.className);
        if (!range) continue;

        const fix = replaceSiteClasses(
          text,
          site,
          first.className,
          [target],
          new Set(selected.map((item) => item.className)),
        );
        const list = selected.map((item) => `\`${item.className}\``).join(" and ");
        results.push(
          diag(
            filePath,
            text,
            range[0],
            `${list} can be written as \`${target}\`.`,
            "prefer-shorthand-spacing",
            fix ?? undefined,
          ),
        );
      }
    }
  }

  return results;
}

// ─── prefer-slash-opacity ──────────────────────────────────────────────────

function isColorUtilityClass(base: string, options?: CustomRuleOptions): boolean {
  if (options?.classifyClass) return options.classifyClass(base) === "color";
  if (splitPaletteClass(base)) return true;

  const utility = splitColorUtility(base);
  if (!utility) return false;
  if (["white", "black", "transparent", "current", "inherit"].includes(utility.value)) {
    return true;
  }
  if (utility.value.startsWith("[") || utility.value.startsWith("(")) return true;
  return options?.themeColors?.has(utility.value) ?? false;
}

function checkPreferSlashOpacity(
  text: string,
  filePath: string,
  options?: CustomRuleOptions,
): Diagnostic[] {
  if (options?.tailwindVersion === 3) return [];

  const results: Diagnostic[] = [];
  for (const site of classSites(text, filePath)) {
    const parsed = site.classes.map((className) => ({ className, token: parseToken(className) }));

    for (const item of parsed) {
      const opacity = splitOpacityUtility(item.token.base);
      if (!opacity) continue;

      const candidates = parsed.filter(
        (candidate) =>
          candidate !== item &&
          candidate.token.variants === item.token.variants &&
          candidate.token.leadingImportant === item.token.leadingImportant &&
          candidate.token.trailingImportant === item.token.trailingImportant &&
          candidate.token.negative === false &&
          candidate.token.base.startsWith(`${opacity.utility}-`) &&
          isColorUtilityClass(candidate.token.base, options),
      );

      const range = tokenRange(text, site, item.className);
      const at = range?.[0] ?? site.offset;

      if (candidates.length !== 1) {
        results.push(
          diag(
            filePath,
            text,
            at,
            `\`${item.className}\` is removed in Tailwind CSS v4. Use the opacity modifier form, e.g. \`bg-black/${opacity.opacity}\`.`,
            "prefer-slash-opacity",
          ),
        );
        continue;
      }

      const color = candidates[0];
      const [colorBase] = color.token.base.split("/");
      const targetBase = opacity.opacity === "100" ? colorBase : `${colorBase}/${opacity.opacity}`;
      const target = buildToken({ ...color.token, base: targetBase });

      const fix = replaceSiteClasses(
        text,
        site,
        color.className,
        [target],
        new Set([item.className, color.className]),
      );

      results.push(
        diag(
          filePath,
          text,
          range?.[0] ?? site.offset,
          `\`${item.className}\` is removed in Tailwind CSS v4. Use \`${target}\` instead.`,
          "prefer-slash-opacity",
          fix ?? undefined,
        ),
      );
    }
  }
  return results;
}

// ─── require-static-classes ────────────────────────────────────────────────

/** The static partial of a dynamic class expression, e.g. `bg-` in `` `bg-${x}` ``. */
function dynamicClassFragment(expression: string): string | null {
  for (const match of expression.matchAll(/([^\s`"'{}]+)\$\{/g)) {
    const fragment = match[1];
    if (fragment.endsWith("-") || fragment.endsWith(":")) return fragment;
  }

  for (const match of expression.matchAll(/["'`]([^"'`]*?)["'`]\s*\+/g)) {
    if (match[1].endsWith("-") || match[1].endsWith(":")) return match[1];
  }
  for (const match of expression.matchAll(/\+\s*["'`]([^"'`]*?)["'`]/g)) {
    if (match[1].startsWith("-")) return match[1];
  }

  return null;
}

function checkRequireStaticClasses(text: string, filePath: string): Diagnostic[] {
  const results: Diagnostic[] = [];
  const helperNames = "cn|clsx|cx|classnames|classNames|twMerge|twJoin|tw";
  const expressions: { index: number; expression: string }[] = [];

  const attribute = /(?:className|class)\s*=\s*\{([^{}]*)\}/g;
  let match: RegExpExecArray | null;
  while ((match = attribute.exec(text)) !== null) {
    expressions.push({ index: match.index, expression: match[1] ?? "" });
  }

  const helper = new RegExp(`(?<![\\w$.])(?:${helperNames})\\s*\\(([^()]*)\\)`, "g");
  while ((match = helper.exec(text)) !== null) {
    expressions.push({ index: match.index, expression: match[1] ?? "" });
  }

  const templatePatterns = [
    /(?:className|class)\s*=\s*\{\s*(`[\s\S]*?`)\s*\}/g,
    new RegExp(`(?<![\\w$.])(?:${helperNames})\\s*\\(\\s*(\`[\\s\\S]*?\`)`, "g"),
  ];
  for (const pattern of templatePatterns) {
    while ((match = pattern.exec(text)) !== null) {
      expressions.push({ index: match.index, expression: match[1] ?? "" });
    }
  }

  const seen = new Set<number>();
  const longest = new Map<number, string>();
  for (const { index, expression } of expressions) {
    const current = longest.get(index);
    if (current === undefined || expression.length > current.length) {
      longest.set(index, expression);
    }
  }

  for (const [index, expression] of longest) {
    if (seen.has(index)) continue;
    seen.add(index);
    if (!expression.includes("+") && !expression.includes("${")) continue;

    const fragment = dynamicClassFragment(expression);
    if (!fragment) continue;

    results.push(
      diag(
        filePath,
        text,
        index,
        `Class list is built dynamically (\`${fragment}\` + value). twlinter cannot verify the generated classes; use complete class strings or a static variant map.`,
        "require-static-classes",
      ),
    );
  }

  return results;
}

// ─── no-arbitrary-values ───────────────────────────────────────────────────

function checkNoArbitraryValues(
  text: string,
  filePath: string,
  options?: CustomRuleOptions,
): Diagnostic[] {
  const policy = options?.noArbitraryValues;
  const allow = compilePatterns(policy?.allow);
  const deny = compilePatterns(policy?.deny);
  const results: Diagnostic[] = [];

  for (const site of classSites(text, filePath)) {
    for (const className of site.classes) {
      const token = parseToken(className);
      if (!/\[[^\]]+\]/.test(token.base)) continue;
      if (matchesAny(allow, className) && !matchesAny(deny, className)) continue;

      const range = tokenRange(text, site, className);
      const message = policy?.message
        ? applyMessage(policy.message, messageData(className, options, []))
        : `\`${className}\` uses an arbitrary value. Use a theme token or a named scale step instead.`;

      results.push(
        diag(filePath, text, range?.[0] ?? site.offset, message, "no-arbitrary-values", undefined),
      );
    }
  }

  return results;
}

// ─── prefer-logical-properties ─────────────────────────────────────────────

function logicalReplacement(base: string): string | null {
  let match = /^(scroll-m|scroll-p|m|p)([lr])-(.+)$/.exec(base);
  if (match) return `${match[1]}${match[2] === "l" ? "s" : "e"}-${match[3]}`;

  match = /^border-([lr])(?:-(.+))?$/.exec(base);
  if (match) return `border-${match[1] === "l" ? "s" : "e"}${match[2] ? `-${match[2]}` : ""}`;

  match = /^rounded-([lr])(?:-(.+))?$/.exec(base);
  if (match) return `rounded-${match[1] === "l" ? "s" : "e"}${match[2] ? `-${match[2]}` : ""}`;

  match = /^rounded-(tl|tr|bl|br)(?:-(.+))?$/.exec(base);
  if (match) {
    const corners: Record<string, string> = { tl: "ss", tr: "se", bl: "es", br: "ee" };
    return `rounded-${corners[match[1]]}${match[2] ? `-${match[2]}` : ""}`;
  }

  match = /^(text|float|clear)-(left|right)$/.exec(base);
  if (match) return `${match[1]}-${match[2] === "left" ? "start" : "end"}`;

  match = /^(left|right)-(.+)$/.exec(base);
  if (match) return `${match[1] === "left" ? "start" : "end"}-${match[2]}`;

  return null;
}

function checkPreferLogicalProperties(text: string, filePath: string): Diagnostic[] {
  const results: Diagnostic[] = [];

  for (const site of classSites(text, filePath)) {
    for (const className of site.classes) {
      const token = parseToken(className);
      const replacement = logicalReplacement(token.base);
      if (!replacement) continue;

      const range = tokenRange(text, site, className);
      const newName = buildToken(token, replacement);
      results.push(
        diag(
          filePath,
          text,
          range?.[0] ?? site.offset,
          `\`${className}\` uses a physical direction. Use the logical property \`${newName}\` for RTL support.`,
          "prefer-logical-properties",
          range ? { range, text: newName } : undefined,
        ),
      );
    }
  }

  return results;
}

// ─── no-inline-styles ──────────────────────────────────────────────────────

function inlineStyleProperty(declarations: string): string | null {
  const match = /(?:^|[;{])\s*([\w-]+)\s*:/.exec(declarations);
  return match?.[1] ?? null;
}

function checkNoInlineStyles(text: string, filePath: string): Diagnostic[] {
  const results: Diagnostic[] = [];
  const jsxRanges: [number, number][] = [];

  const jsx = /style\s*=\s*\{\{([\s\S]*?)\}\}/g;
  let match: RegExpExecArray | null;
  while ((match = jsx.exec(text)) !== null) {
    jsxRanges.push([match.index, match.index + match[0].length]);
    const property = inlineStyleProperty(match[1]);
    results.push(
      diag(
        filePath,
        text,
        match.index,
        property
          ? `Inline style \`${property}\` on an element. Use a Tailwind utility or a component variant instead.`
          : "Inline style on an element. Use a Tailwind utility or a component variant instead.",
        "no-inline-styles",
      ),
    );
  }

  const html = /style\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
  while ((match = html.exec(text)) !== null) {
    if (jsxRanges.some(([start, end]) => match!.index >= start && match!.index < end)) continue;
    const value = match[1] ?? match[2] ?? "";
    if (value.trim() === "") continue;
    const property = inlineStyleProperty(value);
    results.push(
      diag(
        filePath,
        text,
        match.index,
        property
          ? `Inline style \`${property}\` on an element. Use a Tailwind utility or a component variant instead.`
          : "Inline style on an element. Use a Tailwind utility or a component variant instead.",
        "no-inline-styles",
      ),
    );
  }

  return results;
}

// ─── no-unnecessary-whitespace ─────────────────────────────────────────────

function normalizeClassWhitespace(value: string): string {
  return value
    .split("\n")
    .map((line) => line.replace(/[ \t]+/g, " ").trim())
    .join("\n")
    .trim();
}

function checkNoUnnecessaryWhitespace(text: string, filePath: string): Diagnostic[] {
  const results: Diagnostic[] = [];

  for (const { offset, value } of extractClassAttributeValues(text)) {
    const normalized = normalizeClassWhitespace(value);
    if (normalized === value || normalized === "") continue;

    results.push(
      diag(
        filePath,
        text,
        offset,
        "Class list contains unnecessary whitespace.",
        "no-unnecessary-whitespace",
        { range: [offset, offset + value.length], text: normalized },
      ),
    );
  }

  return results;
}

// ─── enforce-important-position ────────────────────────────────────────────

function checkImportantPosition(
  text: string,
  filePath: string,
  options?: CustomRuleOptions,
): Diagnostic[] {
  const version = options?.tailwindVersion ?? 4;
  const results: Diagnostic[] = [];

  for (const site of classSites(text, filePath)) {
    for (const className of site.classes) {
      const token = parseToken(className);
      if (token.leadingImportant === token.trailingImportant) continue;

      const canonical =
        version === 4
          ? { ...token, leadingImportant: false, trailingImportant: true }
          : { ...token, leadingImportant: true, trailingImportant: false };
      const newName = buildToken(canonical);
      if (newName === className) continue;

      const range = tokenRange(text, site, className);
      results.push(
        diag(
          filePath,
          text,
          range?.[0] ?? site.offset,
          `\`${className}\` uses the deprecated important position. Write \`${newName}\` instead.`,
          "enforce-important-position",
          range ? { range, text: newName } : undefined,
        ),
      );
    }
  }

  return results;
}

// ─── enforce-variable-syntax ───────────────────────────────────────────────

function checkVariableSyntax(
  text: string,
  filePath: string,
  options?: CustomRuleOptions,
): Diagnostic[] {
  if (options?.tailwindVersion === 3) return [];

  const results: Diagnostic[] = [];
  for (const site of classSites(text, filePath)) {
    for (const className of site.classes) {
      const token = parseToken(className);
      if (!token.base.includes("[var(") && !/\[--[\w-]+\]/.test(token.base)) continue;

      const replacement = token.base
        .replace(/\[var\((--[\w-]+)\)\]/g, "($1)")
        .replace(/\[(--[\w-]+)\]/g, "($1)");
      if (replacement === token.base) continue;

      const range = tokenRange(text, site, className);
      const newName = buildToken(token, replacement);
      results.push(
        diag(
          filePath,
          text,
          range?.[0] ?? site.offset,
          `\`${className}\` uses the pre-v4 variable syntax. Write \`${newName}\` instead.`,
          "enforce-variable-syntax",
          range ? { range, text: newName } : undefined,
        ),
      );
    }
  }

  return results;
}

// ─── no-restricted-classes ─────────────────────────────────────────────────

function checkNoRestrictedClasses(
  text: string,
  filePath: string,
  options?: CustomRuleOptions,
): Diagnostic[] {
  const policy = options?.noRestrictedClasses;
  const deny = compilePatterns(policy?.deny);
  if (deny.length === 0) return [];
  const allow = compilePatterns(policy?.allow);

  const results: Diagnostic[] = [];
  for (const site of classSites(text, filePath)) {
    for (const className of site.classes) {
      if (!matchesAny(deny, className)) continue;
      if (matchesAny(allow, className)) continue;

      const range = tokenRange(text, site, className);
      const message = policy?.message
        ? applyMessage(policy.message, messageData(className, options, []))
        : `\`${className}\` is restricted in this project.`;

      results.push(
        diag(filePath, text, range?.[0] ?? site.offset, message, "no-restricted-classes"),
      );
    }
  }

  return results;
}

export const CUSTOM_RULES: Record<string, RuleCheck> = {
  "no-duplicate-utilities": checkNoDuplicateUtilities,
  "prefer-truncate-shorthand": checkPreferTruncateShorthand,
  "no-important-abuse": checkNoImportantAbuse,
  "no-sr-only-display-conflict": checkNoSrOnlyDisplayConflict,
  "consistent-negative-arbitrary-values": checkConsistentNegativeArbitraryValues,
  "require-flex-for-flex-utilities": checkRequireFlexForFlexUtilities,
  "prefer-theme-scale": checkPreferThemeScale,
  "no-magic-spacing": checkNoMagicSpacing,
  "detect-conflicts-in-template-literals": checkDetectConflictsInTemplateLiterals,
  "prefer-design-tokens": checkPreferDesignTokens,
  "no-raw-colors": checkNoRawColors,
  "no-deprecated-classes": checkNoDeprecatedClasses,
  "prefer-shorthand-spacing": checkPreferShorthandSpacing,
  "prefer-slash-opacity": checkPreferSlashOpacity,
  "require-static-classes": checkRequireStaticClasses,
  "no-arbitrary-values": checkNoArbitraryValues,
  "prefer-logical-properties": checkPreferLogicalProperties,
  "no-inline-styles": checkNoInlineStyles,
  "no-unnecessary-whitespace": checkNoUnnecessaryWhitespace,
  "enforce-important-position": checkImportantPosition,
  "enforce-variable-syntax": checkVariableSyntax,
  "no-restricted-classes": checkNoRestrictedClasses,
};

export function runCustomRules(
  text: string,
  filePath: string,
  options?: CustomRuleOptions,
): Diagnostic[] {
  const results: Diagnostic[] = [];
  for (const rule of Object.values(CUSTOM_RULES)) {
    try {
      results.push(...rule(text, filePath, options));
    } catch {
      // One failing check should not hide other diagnostics.
    }
  }
  return results;
}

function hasBaseInScope(
  classes: ReturnType<typeof parseClassName>[],
  targetScope: string,
  bases: Set<string>,
): boolean {
  return classes.some((className) => {
    if (!bases.has(className.base)) return false;
    return className.responsive === "" || className.responsive === targetScope;
  });
}
