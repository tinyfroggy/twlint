import {
  extractClassAttributeValues,
  extractClassLists,
  extractElements,
  extractElementsWithClasses,
  extractApplyBlocks,
  extractHelperClassLists,
  extractStringLiterals,
  stripComments,
} from "./utils.js";
import {
  collectJsClassSitesOrNull,
  collectJsDynamicExpressions,
  collectJsTemplateClassSites,
  collectJsxAttributes,
  isJsFile,
} from "./js-sites.js";

import type { ElementClassList, ExtractedClassList, ExtractedElement } from "./utils.js";
import type {
  JsClassSite,
  JsDynamicExpression,
  JsTemplateSite,
  JsxAttributeInfo,
} from "./js-sites.js";

/**
 * Per-file memoized extraction. Rules resolve one of these lazily (or accept
 * an explicit cache in options) so a file is comment-stripped, parsed, and
 * walked once per scan instead of once per rule.
 */
export type RuleExtractionCache = {
  readonly text: string;
  readonly filePath: string;
  strippedSource(): string;
  jsSites(functions: Set<string>): JsClassSite[] | null;
  classSites(functions: Set<string>): ExtractedClassList[];
  elements(): ExtractedElement[];
  elementsWithClasses(): ElementClassList[];
  applyBlocks(): ExtractedClassList[];
  stringLiterals(): ExtractedClassList[];
  attributeValues(): ReturnType<typeof extractClassAttributeValues>;
  templateSites(functions: Set<string>): JsTemplateSite[] | null;
  jsxAttributes(): JsxAttributeInfo[] | null;
  dynamicExpressions(functions: Set<string>): JsDynamicExpression[] | null;
};

const DEFAULT_CACHE_LIMIT = 8;
const defaultCaches = new Map<string, RuleExtractionCache>();
let createdCount = 0;
let hitCount = 0;

function functionKey(functions: Set<string>): string {
  return [...functions].sort().join(",");
}

function dedupeClassSites(sites: ExtractedClassList[]): ExtractedClassList[] {
  const seen = new Set<string>();
  const out: ExtractedClassList[] = [];
  for (const site of sites) {
    const key = `${site.offset}|${site.ranges.map((range) => range.join(",")).join(";")}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(site);
  }
  return out;
}

export function createRuleExtractionCache(text: string, filePath: string): RuleExtractionCache {
  createdCount++;
  let source: string | undefined;
  const stripped = () => {
    if (source === undefined) source = stripComments(text);
    return source;
  };

  const jsSitesByKey = new Map<string, JsClassSite[] | null>();
  const classSitesByKey = new Map<string, ExtractedClassList[]>();
  const templateByKey = new Map<string, JsTemplateSite[] | null>();
  let elementsCache: ExtractedElement[] | undefined;
  let elementsWithClassesCache: ElementClassList[] | undefined;
  let applyCache: ExtractedClassList[] | undefined;
  let stringCache: ExtractedClassList[] | undefined;
  let attributeCache: ReturnType<typeof extractClassAttributeValues> | undefined;
  let jsxAttributesCache: JsxAttributeInfo[] | null | undefined;
  const dynamicByKey = new Map<string, JsDynamicExpression[] | null>();
  const isJs = isJsFile(filePath);

  const jsSites = (functions: Set<string>): JsClassSite[] | null => {
    const key = functionKey(functions);
    if (jsSitesByKey.has(key)) {
      const cached = jsSitesByKey.get(key);
      return cached === undefined ? null : cached;
    }
    const sites = isJs ? collectJsClassSitesOrNull(text, functions) : null;
    jsSitesByKey.set(key, sites);
    return sites;
  };

  const textClassSites = (functions: Set<string>): ExtractedClassList[] => {
    const key = functionKey(functions);
    const cached = classSitesByKey.get(key);
    if (cached) return cached;
    const sourceText = stripped();
    const sites = dedupeClassSites([
      ...extractClassLists(text, sourceText),
      ...extractHelperClassLists(text, functions, sourceText),
    ]);
    classSitesByKey.set(key, sites);
    return sites;
  };

  return {
    text,
    filePath,
    strippedSource: stripped,
    jsSites,
    classSites(functions) {
      if (isJs) {
        const astSites = jsSites(functions);
        // A clean parse with no sites means there is nothing to lint: do not
        // fall back to text extraction, which would read HTML in strings.
        if (astSites !== null) return astSites;
      }
      return textClassSites(functions);
    },
    elements() {
      if (!elementsCache) elementsCache = extractElements(text, stripped());
      return elementsCache;
    },
    elementsWithClasses() {
      if (!elementsWithClassesCache) {
        elementsWithClassesCache = extractElementsWithClasses(text, stripped());
      }
      return elementsWithClassesCache;
    },
    applyBlocks() {
      if (!applyCache) applyCache = extractApplyBlocks(text, stripped());
      return applyCache;
    },
    stringLiterals() {
      if (!stringCache) stringCache = extractStringLiterals(text, stripped());
      return stringCache;
    },
    attributeValues() {
      if (!attributeCache) {
        if (isJs) {
          const attrs = this.jsxAttributes();
          if (attrs !== null) {
            attributeCache = attrs
              .filter(
                (attr) =>
                  (attr.name === "class" || attr.name === "className") &&
                  attr.kind === "string" &&
                  attr.value !== undefined &&
                  attr.value.trim() !== "",
              )
              .map((attr) => {
                const offset = attr.valueStart ?? attr.nameStart;
                const end = attr.valueEnd ?? offset + (attr.value ?? "").length;
                return { offset, value: text.slice(offset, end) };
              })
              .sort((a, b) => a.offset - b.offset);
            return attributeCache;
          }
        }
        attributeCache = extractClassAttributeValues(text, stripped());
      }
      return attributeCache;
    },
    templateSites(functions) {
      const key = functionKey(functions);
      if (templateByKey.has(key)) {
        const cached = templateByKey.get(key);
        return cached === undefined ? null : cached;
      }
      const sites = isJs ? collectJsTemplateClassSites(text, functions) : null;
      templateByKey.set(key, sites);
      return sites;
    },
    jsxAttributes() {
      if (jsxAttributesCache !== undefined) return jsxAttributesCache;
      jsxAttributesCache = isJs ? collectJsxAttributes(text) : null;
      return jsxAttributesCache;
    },
    dynamicExpressions(functions) {
      const key = functionKey(functions);
      if (dynamicByKey.has(key)) {
        const cached = dynamicByKey.get(key);
        return cached === undefined ? null : cached;
      }
      const sites = isJs ? collectJsDynamicExpressions(text, functions) : null;
      dynamicByKey.set(key, sites);
      return sites;
    },
  };
}

/** Resolve an explicit cache from options, or a bounded per-file default cache. */
export function resolveExtractionCache(
  text: string,
  filePath: string,
  provided?: RuleExtractionCache,
): RuleExtractionCache {
  if (provided && provided.text === text && provided.filePath === filePath) {
    hitCount++;
    return provided;
  }

  const key = `${filePath}\u0000${text}`;
  const existing = defaultCaches.get(key);
  if (existing) {
    hitCount++;
    defaultCaches.delete(key);
    defaultCaches.set(key, existing);
    return existing;
  }

  const cache = createRuleExtractionCache(text, filePath);
  defaultCaches.set(key, cache);
  if (defaultCaches.size > DEFAULT_CACHE_LIMIT) {
    const oldest = defaultCaches.keys().next().value;
    if (oldest !== undefined) defaultCaches.delete(oldest);
  }
  return cache;
}

export function clearRuleExtractionCache(): void {
  defaultCaches.clear();
}

export function getExtractionCacheStats(): { created: number; hits: number } {
  return { created: createdCount, hits: hitCount };
}

export function resetExtractionCacheStats(): void {
  createdCount = 0;
  hitCount = 0;
}
