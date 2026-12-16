import {
  COLOR_ATTRIBUTES,
  isRawColorValue,
  splitPaletteClass,
  splitColorUtility,
} from "../color-data.js";
import { nearestColorTokens, parseColor, roleOf } from "../color-values.js";
import { splitOpacityUtility } from "../deprecated-classes.js";
import { boundedEditDistance } from "../../core/class-kind.js";
import { isJsFile } from "../js-sites.js";
import { VARIANT_CLASS_FUNCTIONS, parseClassName } from "../utils.js";
import {
  applyMessage,
  buildToken,
  cacheFor,
  classSites,
  compileContracts,
  compilePolicy,
  contractFor,
  diag,
  evaluatePolicy,
  formatTokenList,
  messageData,
  parseToken,
  replaceSiteClasses,
  themeColorValues,
  themeTarget,
  tokenRangeAt,
  withBase,
} from "../helpers.js";

import type { Diagnostic } from "../../types.js";
import type { CustomRuleOptions } from "../types.js";
import type { Lab } from "../color-values.js";

/** Color keywords that name a color without being a raw palette color. */
const ALLOWED_COLOR_KEYWORDS = new Set(["white", "black", "transparent", "current", "inherit"]);

function colorDeclarationAdvice(
  options: CustomRuleOptions | undefined,
  customClass: string,
): string {
  const version = options?.tailwindVersion ?? 4;
  const target = themeTarget(options);
  if (version === 3) {
    return `or declare one in \`theme.extend.colors\` in ${target} and use \`${customClass}\`.`;
  }
  return `or declare one with \`@theme { --color-custom: <value>; }\` in ${target} and use \`${customClass}\`.`;
}

function rawColorMessage(
  className: string,
  prefix: string,
  replacements: string[],
  options?: CustomRuleOptions,
): string {
  const tokens = options?.themeColors;
  const customClass = withBase(className, `${prefix}-custom`);
  const declare = colorDeclarationAdvice(options, customClass);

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
  const target = themeTarget(options);
  const list = formatTokenList(tokens);
  const version = options?.tailwindVersion ?? 4;
  const add =
    version === 3
      ? `To add a color, add it to \`theme.extend.colors\` in ${target} first.`
      : `To add a color, declare \`@theme { --color-<name>: <value>; }\` in ${target} first.`;

  if (suggestion) {
    return `\`${className}\` is not a declared theme color. Did you mean \`${suggestion}\`? Declared colors: ${list}. ${add}`;
  }
  return `\`${className}\` is not a declared theme color. Use one of: ${list}, or ${add.charAt(0).toLowerCase()}${add.slice(1)}`;
}

/**
 * True when a class is a color utility whose value is not a declared theme
 * color and is not a built-in palette color. The CLI uses this both to report
 * the token and to let `no-unknown-classes` leave it to this rule.
 */
export function isUndeclaredColorToken(token: string, options?: CustomRuleOptions): boolean {
  const colors = options?.themeColors;
  if (!colors || colors.size === 0 || !options?.classifyClass) return false;

  const base = parseClassName(token).base;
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

export function checkNoRawColors(
  text: string,
  filePath: string,
  options?: CustomRuleOptions,
): Diagnostic[] {
  const results: Diagnostic[] = [];
  const themeColors = options?.themeColors;
  const policy = options?.noRawColors;
  const baseAllow = compilePolicy(policy).allow;
  const baseDeny = compilePolicy(policy).deny;
  const contracts = compileContracts(policy?.contracts);
  const values = themeColorValues(options);
  const functions = new Set(VARIANT_CLASS_FUNCTIONS);
  for (const name of policy?.mergeFunctions ?? []) functions.add(name);
  for (const name of policy?.variantFunctions ?? []) functions.add(name);
  const cache = cacheFor(text, filePath, options);

  const classLists = policy?.scanAllStrings ? cache.stringLiterals() : cache.classSites(functions);

  for (const site of classLists) {
    const contract = contractFor(contracts, site.component);
    const compiledPolicy = {
      allow: contract ? [...baseAllow, ...contract.policy.allow] : baseAllow,
      deny: contract ? [...baseDeny, ...contract.policy.deny] : baseDeny,
    };
    const message = contract?.message ?? policy?.message;

    for (let i = 0; i < site.classes.length; i++) {
      const className = site.classes[i];
      const range = tokenRangeAt(site, i);
      const parsed = parseClassName(className);
      const base = parsed.base;
      if (base.includes("[") || base.includes("(")) continue;

      const decision = evaluatePolicy(className, compiledPolicy, { denyOnly: true });
      if (decision === "allow") continue;

      const palette = splitPaletteClass(base);
      if (palette) {
        if (decision !== "deny" && themeColors?.has(palette.color)) continue;
        const replacements = paletteReplacements(className, palette, values, options);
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
            options?.rootDir,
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
      const fix = range && suggestion ? { range, text: suggestion } : undefined;
      const text2 =
        message !== undefined
          ? applyMessage(message, messageData(className, options, suggestion ? [suggestion] : []))
          : undeclaredMessage(className, suggestion, options);
      results.push(
        diag(
          filePath,
          text,
          range?.[0] ?? site.offset,
          text2,
          "no-raw-colors",
          fix,
          options?.rootDir,
        ),
      );
    }
  }

  results.push(...checkRawColorAttributes(text, filePath, options, values, contracts));
  return results;
}

type RawColorAttribute = {
  tag: string;
  name: string;
  value: string;
  range: [number, number];
};

function rawColorAttributes(
  text: string,
  filePath: string,
  options?: CustomRuleOptions,
): RawColorAttribute[] {
  const out: RawColorAttribute[] = [];
  if (isJsFile(filePath)) {
    const attributes = cacheFor(text, filePath, options).jsxAttributes();
    if (!attributes) return out;
    for (const attr of attributes) {
      if (attr.kind !== "string" || attr.value === undefined) continue;
      if (!/^[a-z]/.test(attr.tag)) continue;
      if (!COLOR_ATTRIBUTES.has(attr.name)) continue;
      const start = attr.valueStart ?? attr.nameStart;
      const end = attr.valueEnd ?? start + attr.value.length;
      out.push({ tag: attr.tag, name: attr.name, value: attr.value, range: [start, end] });
    }
    return out;
  }

  for (const element of cacheFor(text, filePath, options).elements()) {
    if (!/^[a-z]/.test(element.tag)) continue;
    for (const entry of element.entries) {
      if (!COLOR_ATTRIBUTES.has(entry.name)) continue;
      if (!entry.literal) continue;
      out.push({
        tag: element.tag,
        name: entry.name,
        value: entry.literal.value,
        range: [entry.literal.offset, entry.literal.end],
      });
    }
  }
  return out;
}

/** Literal values on SVG/JSX color attributes such as `fill="#ec4899"`. */
function checkRawColorAttributes(
  text: string,
  filePath: string,
  options?: CustomRuleOptions,
  values: Map<string, Lab> = new Map(),
  contracts = compileContracts(options?.noRawColors?.contracts),
): Diagnostic[] {
  const results: Diagnostic[] = [];

  for (const attr of rawColorAttributes(text, filePath, options)) {
    if (!isRawColorValue(attr.value)) continue;
    const contract = contractFor(contracts, attr.tag);
    const policy = {
      allow: contract?.policy.allow ?? [],
      deny: contract?.policy.deny ?? [],
    };
    const source = `${attr.name}="${attr.value}"`;
    const decision = evaluatePolicy(source, policy, { denyOnly: true });
    if (decision === "allow") continue;

    const lab = values.size > 0 ? parseColor(attr.value) : null;
    const [token] = lab ? nearestColorTokens(lab, values, "text", 1) : [];
    const replacement = token ? [`var(--color-${token})`] : [];
    const messageTemplate = contract?.message ?? options?.noRawColors?.message;

    const message =
      messageTemplate !== undefined
        ? applyMessage(messageTemplate, messageData(source, options, replacement))
        : token
          ? `\`${source}\` hardcodes a color. Use \`currentColor\` with a text color class, or the nearest theme token: \`var(--color-${token})\`.`
          : `\`${source}\` hardcodes a color. Use \`currentColor\` with a text color class, or reference a theme token with \`var(--color-<name>)\`.`;

    // Only autofix to a real theme token. `currentColor` is a hint in the
    // message, not a safe rewrite: it silently changes rendered colors.
    const fix = token ? { range: attr.range, text: `var(--color-${token})` } : undefined;

    results.push(
      diag(filePath, text, attr.range[0], message, "no-raw-colors", fix, options?.rootDir),
    );
  }

  return results;
}

// ─── prefer-design-tokens ───────────────────────────────────────────────────

function colorDeclarationAdviceForCustom(
  token: string,
  utility: string,
  value: string,
  options?: CustomRuleOptions,
): string {
  const version = options?.tailwindVersion ?? 4;
  const target = themeTarget(options);
  if (version === 3) {
    return `For \`${token}\`, add \`custom: "${value}"\` to \`theme.extend.colors\` in ${target}; use \`${utility}-custom\`. Rename \`custom\` for its role.`;
  }
  return `For \`${token}\`, add \`@theme { --color-custom: ${value}; }\` to ${target}; use \`${utility}-custom\`. Rename \`custom\` for its role.`;
}

export function checkPreferDesignTokens(
  text: string,
  filePath: string,
  options?: CustomRuleOptions,
): Diagnostic[] {
  const results: Diagnostic[] = [];
  const values = themeColorValues(options);

  for (const site of classSites(text, filePath, options)) {
    for (let i = 0; i < site.classes.length; i++) {
      const className = site.classes[i];
      const range = tokenRangeAt(site, i);
      const token = parseToken(className);
      const match = /^([a-z][a-z0-9-]*)-\[(.+)\](?:\/([\w.%]+))?$/.exec(token.base);
      if (!match) continue;
      const [, utility, value, opacity] = match;
      const lab = parseColor(value.replace(/_/g, " "));
      if (!lab) continue;

      const tokenNames = values.size > 0 ? nearestColorTokens(lab, values, roleOf(utility), 2) : [];
      if (tokenNames.length > 0) {
        const targetBase = `${utility}-${tokenNames[0]}${opacity ? `/${opacity}` : ""}`;
        const target = buildToken(token, targetBase);
        results.push(
          diag(
            filePath,
            text,
            range?.[0] ?? site.offset,
            `\`${className}\` uses a raw color value. Use the existing theme token \`${target}\`.`,
            "prefer-design-tokens",
            range ? { range, text: target } : undefined,
            tokenNames.length > 1
              ? [buildToken(token, `${utility}-${tokenNames[1]}${opacity ? `/${opacity}` : ""}`)]
              : undefined,
            options?.rootDir,
          ),
        );
        continue;
      }

      const customBase = `${utility}-custom${opacity ? `/${opacity}` : ""}`;
      const message = colorDeclarationAdviceForCustom(className, utility, value, options).replace(
        `use \`${utility}-custom\``,
        `use \`${buildToken(token, customBase)}\``,
      );
      results.push(
        diag(
          filePath,
          text,
          range?.[0] ?? site.offset,
          message,
          "prefer-design-tokens",
          options?.rootDir,
        ),
      );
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

export function checkPreferSlashOpacity(
  text: string,
  filePath: string,
  options?: CustomRuleOptions,
): Diagnostic[] {
  if (options?.tailwindVersion === 3) return [];

  const results: Diagnostic[] = [];
  for (const site of classSites(text, filePath, options)) {
    const parsed = site.classes.map((className, index) => ({
      className,
      index,
      token: parseToken(className),
    }));

    for (const item of parsed) {
      const opacity = splitOpacityUtility(item.token.base);
      if (!opacity) continue;

      const candidates = parsed.filter(
        (candidate) =>
          candidate.index !== item.index &&
          candidate.token.variants === item.token.variants &&
          candidate.token.leadingImportant === item.token.leadingImportant &&
          candidate.token.trailingImportant === item.token.trailingImportant &&
          candidate.token.negative === false &&
          candidate.token.base.startsWith(`${opacity.utility}-`) &&
          isColorUtilityClass(candidate.token.base, options),
      );

      const range = tokenRangeAt(site, item.index);
      const at = range?.[0] ?? site.offset;

      if (candidates.length !== 1) {
        results.push(
          diag(
            filePath,
            text,
            at,
            `\`${item.className}\` is removed in Tailwind CSS v4. Use the opacity modifier form, e.g. \`${opacity.utility}-black/${opacity.opacity}\`.`,
            "prefer-slash-opacity",
            options?.rootDir,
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
        color.index,
        [target],
        new Set([item.index, color.index]),
      );

      results.push(
        diag(
          filePath,
          text,
          range?.[0] ?? site.offset,
          `\`${item.className}\` is removed in Tailwind CSS v4. Use \`${target}\` instead.`,
          "prefer-slash-opacity",
          fix ?? undefined,
          options?.rootDir,
        ),
      );
    }
  }
  return results;
}
