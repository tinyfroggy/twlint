import { deprecatedReplacement } from "../deprecated-classes.js";
import {
  buildToken,
  classSites,
  diag,
  parseToken,
  replaceSiteClasses,
  themeTarget,
  tokenRangeAt,
} from "../helpers.js";

import type { Diagnostic } from "../../types.js";
import type { CustomRuleOptions } from "../types.js";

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

export function checkPreferThemeScale(
  text: string,
  filePath: string,
  options?: CustomRuleOptions,
): Diagnostic[] {
  const version = options?.tailwindVersion ?? 4;
  const results: Diagnostic[] = [];
  const arbitraryValueRe = /^(.+)-\[(\d+(?:\.\d+)?)(px|rem|em|pt|pc|mm|cm)\](?:\/([^\s]+))?$/;

  for (const site of classSites(text, filePath, options)) {
    for (let i = 0; i < site.classes.length; i++) {
      const className = site.classes[i];
      const token = parseToken(className);
      const match = arbitraryValueRe.exec(token.base);
      if (!match) continue;

      const utility = match[1];
      const value = Number(match[2]);
      const unit = match[3];
      const opacitySuffix = match[4] ? `/${match[4]}` : "";
      const valueWithUnit = `${match[2]}${unit}`;
      const arbitraryBase = `${utility}-[${valueWithUnit}]${opacitySuffix}`;
      const arbitraryClass = buildToken(token, arbitraryBase);
      const range = tokenRangeAt(site, i);

      if (utility === "text") {
        const pixels = toPixels(value, unit);
        const nearest =
          pixels === undefined ? undefined : nearestFontSize(pixels, options?.fontSizes);
        const difference =
          nearest === undefined || pixels === undefined ? undefined : nearest.pixels - pixels;

        if (nearest !== undefined && difference === 0) {
          const target = buildToken(token, `text-${nearest.name}${opacitySuffix}`);
          results.push(
            diag(
              filePath,
              text,
              range?.[0] ?? site.offset,
              `\`${className}\` matches ${nearest.custom ? "project" : "built-in"} \`text-${nearest.name}\` (${nearest.pixels}px). Use \`${target}\`.`,
              "prefer-theme-scale",
              options?.rootDir,
            ),
          );
          continue;
        }

        if (version === 3) continue;

        const customName = pixels === undefined ? "custom" : String(pixels).replace(".", "_");
        const targetClass = buildToken(token, `text-${customName}${opacitySuffix}`);
        const target = themeTarget(options);
        const message =
          nearest !== undefined && difference !== undefined
            ? `\`${className}\`: nearest is \`text-${nearest.name}\` (${nearest.pixels}px, ${Math.abs(difference)}px ${difference > 0 ? "larger" : "smaller"}). Exact: add \`@theme { --text-${customName}: ${valueWithUnit}; }\` to ${target}; use \`${targetClass}\`.`
            : `No built-in token for \`${className}\`. Add \`@theme { --text-${customName}: ${valueWithUnit}; }\` to ${target}; use \`${targetClass}\`.`;
        results.push(
          diag(
            filePath,
            text,
            range?.[0] ?? site.offset,
            message,
            "prefer-theme-scale",
            options?.rootDir,
          ),
        );
        continue;
      }

      if (!SPACING_UTILITIES.test(utility)) continue;
      if (unit !== "px" && unit !== "rem") continue;
      if (version === 3 && !isV3SpacingValue(value, unit)) continue;

      const themeVal =
        version === 3 && unit === "px" && value === 1
          ? "px"
          : toScaleValue(value, unit, options?.spacingBase);
      const target = buildToken(token, `${utility}-${themeVal}${opacitySuffix}`);
      results.push(
        diag(
          filePath,
          text,
          range?.[0] ?? site.offset,
          `Prefer Tailwind's spacing scale over \`${arbitraryClass}\`. Use \`${target}\` instead.`,
          "prefer-theme-scale",
          options?.rootDir,
        ),
      );
    }
  }
  return results;
}

// ─── no-magic-spacing ───────────────────────────────────────────────────────

export function checkNoMagicSpacing(
  text: string,
  filePath: string,
  options?: CustomRuleOptions,
): Diagnostic[] {
  const version = options?.tailwindVersion ?? 4;
  const results: Diagnostic[] = [];
  const spacingRe = /^(.+)-\[(\d+(?:\.\d+)?)(px|rem)\]$/;

  for (const site of classSites(text, filePath, options)) {
    for (let i = 0; i < site.classes.length; i++) {
      const className = site.classes[i];
      const token = parseToken(className);
      const match = spacingRe.exec(token.base);
      if (!match) continue;
      const utility = match[1];
      if (!SPACING_UTILITIES.test(utility)) continue;

      const rawValue = match[2];
      const value = Number(rawValue);
      const unit = match[3];
      const scaleValue = toScaleValue(value, unit, options?.spacingBase);
      if (Number.isInteger(scaleValue)) continue;
      if (version === 3 && !isV3SpacingValue(value, unit)) continue;

      const arbitraryBase = `${utility}-[${rawValue}${unit}]`;
      const arbitraryClass = buildToken(token, arbitraryBase);
      const suggestionValue =
        version === 3 && unit === "px" && value === 1 ? "px" : String(scaleValue);
      const target = buildToken(token, `${utility}-${suggestionValue}`);
      const range = tokenRangeAt(site, i);
      results.push(
        diag(
          filePath,
          text,
          range?.[0] ?? site.offset,
          `Class \`${arbitraryClass}\` can be written as \`${target}\`.`,
          "no-magic-spacing",
          options?.rootDir,
        ),
      );
    }
  }
  return results;
}

// ─── no-deprecated-classes ─────────────────────────────────────────────────

export function checkNoDeprecatedClasses(
  text: string,
  filePath: string,
  options?: CustomRuleOptions,
): Diagnostic[] {
  if (options?.tailwindVersion === 3) return [];

  const results: Diagnostic[] = [];
  for (const site of classSites(text, filePath, options)) {
    for (let i = 0; i < site.classes.length; i++) {
      const className = site.classes[i];
      const token = parseToken(className);
      if (token.negative) continue;

      const replacement = deprecatedReplacement(token.base);
      if (!replacement) continue;

      const range = tokenRangeAt(site, i);
      const newName = buildToken(token, replacement);
      results.push(
        diag(
          filePath,
          text,
          range?.[0] ?? site.offset,
          `\`${className}\` is deprecated in Tailwind CSS v4. Use \`${newName}\` instead.`,
          "no-deprecated-classes",
          range ? { range, text: newName } : undefined,
          options?.rootDir,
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
    validValue: (value) =>
      /^(?:\d+(?:\.\d+)?(?:\/\d+)?|\[.+\]|\(.+\)|auto|full|px|screen|min|max|fit)$/.test(value),
  },
  { prefixes: ["top", "right", "bottom", "left"], shorthand: "inset" },
];

function shorthandValue(base: string, prefix: string): string | null {
  if (base === prefix) return "";
  if (base.startsWith(`${prefix}-`)) return base.slice(prefix.length + 1);
  return null;
}

function scopeKeyOf(token: ReturnType<typeof parseToken>): string {
  return [token.variants, token.leadingImportant, token.trailingImportant, token.negative].join(
    "|",
  );
}

export function checkPreferShorthandSpacing(
  text: string,
  filePath: string,
  options?: CustomRuleOptions,
): Diagnostic[] {
  const version = options?.tailwindVersion ?? 4;
  const results: Diagnostic[] = [];

  for (const site of classSites(text, filePath, options)) {
    const parsed = site.classes.map((className, index) => ({
      className,
      index,
      token: parseToken(className),
    }));

    for (const group of SHORTHAND_GROUPS) {
      if (group.v4Only && version === 3) continue;

      const byScope = new Map<
        string,
        Map<
          string,
          {
            className: string;
            index: number;
            token: ReturnType<typeof parseToken>;
            value: string;
          }[]
        >
      >();

      for (const item of parsed) {
        const scope = scopeKeyOf(item.token);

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

      for (const [scope, entry] of byScope) {
        const matches = group.prefixes.map((prefix) => entry.get(prefix) ?? []);
        if (matches.some((list) => list.length !== 1)) continue;

        const selected = matches.map((list) => list[0]);
        const values = new Set(selected.map((item) => item.value));
        if (values.size !== 1) continue;

        const value = selected[0].value;
        const targetBase = value === "" ? group.shorthand : `${group.shorthand}-${value}`;
        const first = selected[0];
        const target = buildToken(first.token, targetBase);

        const alreadyPresent = parsed.some((candidate) => {
          if (scopeKeyOf(candidate.token) !== scope) return false;
          const candidateValue = shorthandValue(candidate.token.base, group.shorthand);
          return candidateValue === value || candidate.token.base === targetBase;
        });
        if (alreadyPresent) continue;

        // A different value in the same scope means collapsing would change
        // which utility wins, so leave that class list alone.
        const conflicting = parsed.some((candidate) => {
          if (scopeKeyOf(candidate.token) !== scope) return false;
          if (
            group.prefixes.some(
              (prefix) =>
                candidate.token.base === prefix || candidate.token.base.startsWith(`${prefix}-`),
            )
          ) {
            return false;
          }
          return (
            candidate.token.base === group.shorthand ||
            candidate.token.base.startsWith(`${group.shorthand}-`)
          );
        });
        if (conflicting) continue;

        const range = tokenRangeAt(site, first.index);
        if (!range) continue;

        const fix = replaceSiteClasses(
          text,
          site,
          first.index,
          [target],
          new Set(selected.map((item) => item.index)),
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
            options?.rootDir,
          ),
        );
      }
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

export function checkPreferLogicalProperties(
  text: string,
  filePath: string,
  options?: CustomRuleOptions,
): Diagnostic[] {
  const results: Diagnostic[] = [];

  for (const site of classSites(text, filePath, options)) {
    for (let i = 0; i < site.classes.length; i++) {
      const className = site.classes[i];
      const token = parseToken(className);
      const replacement = logicalReplacement(token.base);
      if (!replacement) continue;

      const range = tokenRangeAt(site, i);
      const newName = buildToken(token, replacement);
      results.push(
        diag(
          filePath,
          text,
          range?.[0] ?? site.offset,
          `\`${className}\` uses a physical direction. Use the logical property \`${newName}\` for RTL support.`,
          "prefer-logical-properties",
          range ? { range, text: newName } : undefined,
          options?.rootDir,
        ),
      );
    }
  }

  return results;
}
