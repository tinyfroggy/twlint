import { isJsFile } from "../js-sites.js";
import { isComponentTag, parseClassName } from "../utils.js";
import {
  applyMessage,
  buildToken,
  cacheFor,
  classSites,
  compilePolicy,
  diag,
  evaluatePolicy,
  messageData,
  parseToken,
  tokenRangeAt,
} from "../helpers.js";

import type { Diagnostic } from "../../types.js";
import type { CustomRuleOptions } from "../types.js";

// ─── require-flex-for-flex-utilities ────────────────────────────────────────

const FLEX_DISPLAY_BASES = new Set(["flex", "inline-flex"]);

const FLEX_CONTAINER_CLASSES = new Set([
  "flex-col",
  "flex-row",
  "flex-wrap",
  "flex-nowrap",
  "flex-col-reverse",
  "flex-row-reverse",
  "flex-wrap-reverse",
]);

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

export function checkRequireFlexForFlexUtilities(
  text: string,
  filePath: string,
  options?: CustomRuleOptions,
): Diagnostic[] {
  const results: Diagnostic[] = [];

  for (const site of classSites(text, filePath, options)) {
    if (site.component && isComponentTag(site.component)) continue;

    const classes = site.classes.map((className) => parseClassName(className));
    for (let i = 0; i < classes.length; i++) {
      const culprit = classes[i];
      if (culprit.negative || culprit.important) continue;
      if (!FLEX_CONTAINER_CLASSES.has(culprit.base)) continue;
      if (hasBaseInScope(classes, culprit.responsive, FLEX_DISPLAY_BASES)) continue;

      const range = tokenRangeAt(site, i);
      results.push(
        diag(
          filePath,
          text,
          range?.[0] ?? site.offset,
          `\`${culprit.base}\` requires \`flex\` or \`inline-flex\` to have an effect.`,
          "require-flex-for-flex-utilities",
          options?.rootDir,
        ),
      );
    }
  }

  return results;
}

// ─── no-arbitrary-values ───────────────────────────────────────────────────

export function checkNoArbitraryValues(
  text: string,
  filePath: string,
  options?: CustomRuleOptions,
): Diagnostic[] {
  const policy = options?.noArbitraryValues;
  const compiled = compilePolicy(policy);
  const results: Diagnostic[] = [];

  for (const site of classSites(text, filePath, options)) {
    for (let i = 0; i < site.classes.length; i++) {
      const className = site.classes[i];
      const token = parseToken(className);
      if (!/\[[^\]]+\]/.test(token.base)) continue;
      const decision = evaluatePolicy(className, compiled);
      if (decision === "allow") continue;

      const range = tokenRangeAt(site, i);
      const message = policy?.message
        ? applyMessage(policy.message, messageData(className, options, []))
        : `\`${className}\` uses an arbitrary value. Use a theme token or a named scale step instead.`;

      results.push(
        diag(
          filePath,
          text,
          range?.[0] ?? site.offset,
          message,
          "no-arbitrary-values",
          options?.rootDir,
        ),
      );
    }
  }

  return results;
}

// ─── no-inline-styles ───────────────────────────────────────────────────────

function inlineStyleProperty(declarations: string): string | null {
  const match = /(?:^|[;{])\s*([\w-]+)\s*:/.exec(declarations);
  return match?.[1] ?? null;
}

function inlineStyleMessage(property: string | null): string {
  return property
    ? `Inline style \`${property}\` on an element. Use a Tailwind utility or a component variant instead.`
    : "Inline style on an element. Use a Tailwind utility or a component variant instead.";
}

export function checkNoInlineStyles(
  text: string,
  filePath: string,
  options?: CustomRuleOptions,
): Diagnostic[] {
  const results: Diagnostic[] = [];
  const cache = cacheFor(text, filePath, options);

  if (isJsFile(filePath)) {
    const attributes = cache.jsxAttributes();
    if (attributes) {
      for (const attr of attributes) {
        if (attr.name !== "style") continue;
        if (attr.kind === "object") {
          results.push(
            diag(
              filePath,
              text,
              attr.nameStart,
              inlineStyleMessage(attr.property ?? null),
              "no-inline-styles",
              options?.rootDir,
            ),
          );
        } else if (attr.kind === "string" && attr.value?.trim()) {
          results.push(
            diag(
              filePath,
              text,
              attr.nameStart,
              inlineStyleMessage(inlineStyleProperty(attr.value)),
              "no-inline-styles",
              options?.rootDir,
            ),
          );
        }
      }
      return results;
    }
  }

  const source = cache.strippedSource();
  const jsxRanges: [number, number][] = [];

  const jsx = /style\s*=\s*\{\{([\s\S]*?)\}\}/g;
  let match: RegExpExecArray | null;
  while ((match = jsx.exec(source)) !== null) {
    jsxRanges.push([match.index, match.index + match[0].length]);
    const property = inlineStyleProperty(match[1]);
    results.push(
      diag(
        filePath,
        text,
        match.index,
        inlineStyleMessage(property),
        "no-inline-styles",
        options?.rootDir,
      ),
    );
  }

  const html = /style\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
  while ((match = html.exec(source)) !== null) {
    if (jsxRanges.some(([start, end]) => match!.index >= start && match!.index < end)) continue;
    const value = match[1] ?? match[2] ?? "";
    if (value.trim() === "") continue;
    const property = inlineStyleProperty(value);
    results.push(
      diag(
        filePath,
        text,
        match.index,
        inlineStyleMessage(property),
        "no-inline-styles",
        options?.rootDir,
      ),
    );
  }

  return results;
}

// ─── enforce-important-position ────────────────────────────────────────────

export function checkImportantPosition(
  text: string,
  filePath: string,
  options?: CustomRuleOptions,
): Diagnostic[] {
  const version = options?.tailwindVersion ?? 4;
  const results: Diagnostic[] = [];

  for (const site of classSites(text, filePath, options)) {
    for (let i = 0; i < site.classes.length; i++) {
      const className = site.classes[i];
      const token = parseToken(className);
      if (token.leadingImportant === token.trailingImportant) continue;

      const canonical =
        version === 4
          ? { ...token, leadingImportant: false, trailingImportant: true }
          : { ...token, leadingImportant: true, trailingImportant: false };
      const newName = buildToken(canonical);
      if (newName === className) continue;

      const range = tokenRangeAt(site, i);
      results.push(
        diag(
          filePath,
          text,
          range?.[0] ?? site.offset,
          `\`${className}\` uses the deprecated important position. Write \`${newName}\` instead.`,
          "enforce-important-position",
          range ? { range, text: newName } : undefined,
          options?.rootDir,
        ),
      );
    }
  }

  return results;
}

// ─── enforce-variable-syntax ───────────────────────────────────────────────

function convertBracketContent(content: string): string | null {
  const trimmed = content.trim();
  const varMatch = /^(?:([a-zA-Z-]+):)?var\(\s*(--[\w-]+)\s*(.*)\)$/.exec(trimmed);
  if (varMatch) {
    const typePrefix = varMatch[1] ? `${varMatch[1]}:` : "";
    const rest = varMatch[3];
    return `(${typePrefix}${varMatch[2]}${rest})`;
  }
  const bareMatch = /^(?:([a-zA-Z-]+):)?(--[\w-]+)$/.exec(trimmed);
  if (bareMatch) {
    return `(${bareMatch[1] ? `${bareMatch[1]}:` : ""}${bareMatch[2]})`;
  }
  return null;
}

function convertVariableSyntax(base: string): string {
  return base.replace(/\[([^[\]]+)\]/g, (whole, content: string) => {
    const converted = convertBracketContent(content);
    return converted === null ? whole : converted;
  });
}

export function checkVariableSyntax(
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
      const replacement = convertVariableSyntax(token.base);
      if (replacement === token.base) continue;

      const range = tokenRangeAt(site, i);
      const newName = buildToken(token, replacement);
      results.push(
        diag(
          filePath,
          text,
          range?.[0] ?? site.offset,
          `\`${className}\` uses the pre-v4 variable syntax. Write \`${newName}\` instead.`,
          "enforce-variable-syntax",
          range ? { range, text: newName } : undefined,
          options?.rootDir,
        ),
      );
    }
  }

  return results;
}

// ─── no-restricted-classes ─────────────────────────────────────────────────

export function checkNoRestrictedClasses(
  text: string,
  filePath: string,
  options?: CustomRuleOptions,
): Diagnostic[] {
  const policy = options?.noRestrictedClasses;
  const compiled = compilePolicy(policy);
  if (compiled.deny.length === 0) return [];

  const results: Diagnostic[] = [];
  for (const site of classSites(text, filePath, options)) {
    for (let i = 0; i < site.classes.length; i++) {
      const className = site.classes[i];
      const decision = evaluatePolicy(className, compiled);
      if (decision !== "deny") continue;

      const range = tokenRangeAt(site, i);
      const message = policy?.message
        ? applyMessage(policy.message, messageData(className, options, []))
        : `\`${className}\` is restricted in this project.`;

      results.push(
        diag(
          filePath,
          text,
          range?.[0] ?? site.offset,
          message,
          "no-restricted-classes",
          options?.rootDir,
        ),
      );
    }
  }

  return results;
}
