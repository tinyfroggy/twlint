import { resolveExtractionCache } from "./cache.js";
import {
  checkConsistentNegativeArbitraryValues,
  checkDetectConflictsInTemplateLiterals,
  checkNoDuplicateUtilities,
  checkNoImportantAbuse,
  checkNoSrOnlyDisplayConflict,
  checkPreferTruncateShorthand,
} from "./rules/class-lists.js";
import {
  checkNoDeprecatedClasses,
  checkNoMagicSpacing,
  checkPreferLogicalProperties,
  checkPreferShorthandSpacing,
  checkPreferThemeScale,
} from "./rules/spacing.js";
import {
  checkNoRawColors,
  checkPreferDesignTokens,
  checkPreferSlashOpacity,
} from "./rules/colors.js";
import {
  checkImportantPosition,
  checkNoRestrictedClasses,
  checkNoArbitraryValues,
  checkNoInlineStyles,
  checkRequireFlexForFlexUtilities,
  checkVariableSyntax,
} from "./rules/layout.js";
import { checkNoUnnecessaryWhitespace, checkRequireStaticClasses } from "./rules/markup.js";

import type { Diagnostic } from "../types.js";
import type { CustomRuleOptions, RuleCheck } from "./types.js";

export type { RuleExtractionCache } from "./cache.js";
export type {
  ClassPolicy,
  CustomRuleOptions,
  NoRawColorsContract,
  NoRawColorsPolicy,
  RuleCheck,
} from "./types.js";
export { isUndeclaredColorToken } from "./rules/colors.js";
export {
  applyMessage,
  buildToken,
  compilePatterns,
  compilePolicy,
  diag,
  evaluatePolicy,
  matchesAny,
  parseToken,
  policyCandidates,
  tokenRangeAt,
  withBase,
} from "./helpers.js";
export {
  createRuleExtractionCache,
  clearRuleExtractionCache,
  getExtractionCacheStats,
  resolveExtractionCache,
  resetExtractionCacheStats,
} from "./cache.js";

/**
 * Named registry of the built-in custom rules. The CLI runs every entry
 * through `runCustomRules`; the ESLint/Oxlint plugin exposes each entry as
 * its own rule module.
 */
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
  const cache = resolveExtractionCache(text, filePath, options?.cache);
  const sharedOptions: CustomRuleOptions =
    options?.cache === cache ? options : { ...options, cache };
  for (const rule of Object.values(CUSTOM_RULES)) {
    try {
      results.push(...rule(text, filePath, sharedOptions));
    } catch {
      // One failing check should not hide other diagnostics.
    }
  }
  return results;
}
