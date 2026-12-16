/**
 * Programmatic API for twlinter.
 *
 * The CLI and plugin share the same validation engine; embedding tools (agents,
 * editors, daemons, MCP servers) should import this module instead of spawning
 * the CLI. All relative paths resolve against the explicit `rootDir`, never
 * process.cwd().
 */
import { createRequire } from "node:module";

import { loadConfig } from "./rules/load-config.js";
import { resolveConfig } from "./rules/config.js";

const require = createRequire(import.meta.url);
const { version } = require("../package.json") as { version: string };

export const TOOL_VERSION = version;
export {
  lintProject,
  chooseWorkerCount,
  cleanupProjectTempFiles,
  clearValidationStateCache,
} from "./core/lint-project.js";
export { loadConfig, resolveConfig };
export { runDoctor, listRules } from "./core/doctor.js";
export { RULE_CATALOG, RULE_IDS, RULE_BY_ID, isRuleId, ruleMeta } from "./rules/catalog.js";
export {
  validateConfig,
  configWarnings,
  configErrors,
  validateRuleOptions,
} from "./rules/config.js";
export { filterSuppressed, createSuppressionMatcher } from "./core/suppressions.js";
export { applyBaseline, baselineEntriesFor, loadBaseline, writeBaseline } from "./core/baseline.js";
export {
  renderJson,
  renderPretty,
  renderAgent,
  renderGithub,
  renderSarif,
  renderNdjson,
} from "./reporters/index.js";
export type { LintOptions } from "./core/lint-project.js";
export type { LoadedConfig } from "./rules/load-config.js";
export type {
  ResolvedConfig,
  ResolvedRule,
  RuleSetting,
  TwlinterConfig,
  TwlinterOverride,
  TwlinterRulesConfig,
} from "./rules/config.js";
export type { RuleMeta, RuleCapability, RuleType } from "./rules/catalog.js";
export type { CustomRuleExtension, CustomRuleOptions } from "./rules/extension.js";
export type { DoctorReport, DoctorRule } from "./core/doctor.js";
export type { BaselineEntry, BaselineFile } from "./core/baseline.js";
export type {
  AppliedFix,
  CandidateInput,
  CacheStats,
  Diagnostic,
  DiagnosticFix,
  FailedRule,
  LintResult,
  SkippedFile,
  SkippedRule,
} from "./types.js";
export { RESULT_SCHEMA_VERSION } from "./types.js";
