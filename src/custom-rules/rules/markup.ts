import { isJsFile } from "../js-sites.js";
import { CLASS_HELPER_FUNCTIONS } from "../utils.js";
import { cacheFor, diag } from "../helpers.js";

import type { Diagnostic } from "../../types.js";
import type { CustomRuleOptions } from "../types.js";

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

type DynamicExpression = {
  start: number;
  end: number;
  expression: string;
};

export function checkRequireStaticClasses(
  text: string,
  filePath: string,
  options?: CustomRuleOptions,
): Diagnostic[] {
  const results: Diagnostic[] = [];
  const cache = cacheFor(text, filePath, options);
  if (isJsFile(filePath)) {
    const dynamic = cache.dynamicExpressions(CLASS_HELPER_FUNCTIONS);
    if (dynamic !== null) {
      for (const entry of dynamic) {
        if (!entry.source.includes("+") && !entry.source.includes("${")) continue;
        const fragment = dynamicClassFragment(entry.source);
        if (!fragment) continue;
        results.push(
          diag(
            filePath,
            text,
            entry.start,
            `Class list is built dynamically (\`${fragment}\` + value). twlinter cannot verify the generated classes; use complete class strings or a static variant map.`,
            "require-static-classes",
            options?.rootDir,
          ),
        );
      }
      return results;
    }
  }
  const source = cache.strippedSource();
  const helperNames = "cn|clsx|cx|classnames|classNames|twMerge|twJoin|tw";
  const expressions: DynamicExpression[] = [];

  const attribute = /(?<![\w-])(?:className|class)\s*=\s*\{([^{}]*)\}/g;
  let match: RegExpExecArray | null;
  while ((match = attribute.exec(source)) !== null) {
    expressions.push({
      start: match.index,
      end: match.index + match[0].length,
      expression: match[1] ?? "",
    });
  }

  const helper = new RegExp(`(?<![\\w$.])(?:${helperNames})\\s*\\(([^()]*)\\)`, "g");
  while ((match = helper.exec(source)) !== null) {
    expressions.push({
      start: match.index,
      end: match.index + match[0].length,
      expression: match[1] ?? "",
    });
  }

  const templatePatterns = [
    /(?<![\w-])(?:className|class)\s*=\s*\{\s*(`(?:\\.|[^`])*`)\s*\}/g,
    new RegExp(`(?<![\\w$.])(?:${helperNames})\\s*\\(\\s*(\`(?:\\\\.|[^\`])*\`)`, "g"),
  ];
  for (const pattern of templatePatterns) {
    while ((match = pattern.exec(source)) !== null) {
      expressions.push({
        start: match.index,
        end: match.index + match[0].length,
        expression: match[1] ?? "",
      });
    }
  }

  // Keep the outermost expression when two patterns match the same construct,
  // e.g. `className={cn("bg-" + color)}`.
  expressions.sort((a, b) => a.start - b.start || b.end - b.start - (a.end - a.start));
  const kept: DynamicExpression[] = [];
  for (const candidate of expressions) {
    const overlaps = kept.some(
      (existing) => candidate.start < existing.end && candidate.end > existing.start,
    );
    if (!overlaps) kept.push(candidate);
  }

  for (const { start, expression } of kept) {
    if (!expression.includes("+") && !expression.includes("${")) continue;

    const fragment = dynamicClassFragment(expression);
    if (!fragment) continue;

    results.push(
      diag(
        filePath,
        text,
        start,
        `Class list is built dynamically (\`${fragment}\` + value). twlinter cannot verify the generated classes; use complete class strings or a static variant map.`,
        "require-static-classes",
        options?.rootDir,
      ),
    );
  }

  return results;
}

// ─── no-unnecessary-whitespace ─────────────────────────────────────────────

function normalizeClassWhitespace(value: string): string {
  if (!/[\r\n]/.test(value)) {
    return value.replace(/[ \t]+/g, " ").trim();
  }

  const parts = value.split(/(\r\n|\n|\r)/);
  for (let i = 0; i < parts.length; i += 2) {
    const line = parts[i];
    const leading = /^[ \t]*/.exec(line)?.[0] ?? "";
    const rest = line
      .slice(leading.length)
      .replace(/[ \t]+/g, " ")
      .trimEnd();
    parts[i] = rest === "" ? "" : leading + rest;
  }
  return parts.join("");
}

export function checkNoUnnecessaryWhitespace(
  text: string,
  filePath: string,
  options?: CustomRuleOptions,
): Diagnostic[] {
  const results: Diagnostic[] = [];

  for (const { offset, value } of cacheFor(text, filePath, options).attributeValues()) {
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
        options?.rootDir,
      ),
    );
  }

  return results;
}
