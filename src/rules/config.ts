import path from "node:path";

import { RULE_CATALOG, RULE_BY_ID, RULE_IDS } from "./catalog.js";
import { matchesFilePattern } from "../discovery/glob.js";

import type { RuleDefaultSeverity, RuleMeta } from "./catalog.js";

export type RuleSeverity = "off" | "warn" | "error";

/**
 * A rule setting: `"error"`, `["warn", options]`, `false` to disable, or
 * `true` to enable at the catalog default severity (`warn` for opt-in rules).
 */
export type RuleSetting = RuleSeverity | boolean | [RuleSeverity, unknown];

export type TwlinterRulesConfig = Record<string, RuleSetting>;

/** Rule overrides scoped to files matching any of `files`. */
export type TwlinterOverride = {
  files: string[];
  rules?: TwlinterRulesConfig;
};

/** The user-facing config shape, shared by the CLI and the plugin. */
export type TwlinterConfig = {
  /** Optional JSON Schema URL; ignored at runtime. */
  $schema?: string;
  rules?: TwlinterRulesConfig;
  /** Extra glob(s) to ignore, relative to the project root. */
  ignore?: string[];
  /** Restrict the scan to these glob(s). */
  files?: string[];
  /** Per-glob rule overrides, applied in order over `rules`. */
  overrides?: TwlinterOverride[];
  /** Explicit Tailwind v4 CSS entry file, relative to the project root. */
  cssEntry?: string;
  /** Extension list used to build discovery patterns when `files` is omitted. */
  extensions?: string[];
};

export type ResolvedRule = {
  meta: RuleMeta;
  /** `"off"` when disabled. */
  severity: RuleSeverity;
  options?: unknown;
  /** True when the user explicitly configured this rule. */
  explicit: boolean;
  /** Option validation errors when invalid options were dropped. */
  optionErrors?: string[];
};

export type ConfigIssueSeverity = "warning" | "error";

export type ConfigIssueCode =
  | "unknown-rule"
  | "invalid-rule-setting"
  | "invalid-rule-options"
  | "invalid-config";

export type ConfigIssue = {
  severity: ConfigIssueSeverity;
  code: ConfigIssueCode;
  message: string;
  /** Dotted config path such as `rules.no-raw-colors` or `overrides[0].files`. */
  path?: string;
  rule?: string;
};

export type ConfigValidationResult = {
  valid: boolean;
  issues: ConfigIssue[];
  warnings: string[];
  errors: string[];
};

export type RuleOptionValidationResult = {
  valid: boolean;
  errors: string[];
  warnings: string[];
};

export type ResolvedConfig = ConfigValidationResult & {
  all: ResolvedRule[];
  enabled: ResolvedRule[];
  unknownRules: string[];
  invalidRules: string[];
};

const TOP_LEVEL_KEYS = new Set([
  "$schema",
  "rules",
  "ignore",
  "files",
  "overrides",
  "cssEntry",
  "extensions",
]);
const OVERRIDE_KEYS = new Set(["files", "rules"]);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function validateSchemaValue(
  schema: unknown,
  value: unknown,
  valuePath: string,
  errors: string[],
): void {
  if (!isPlainObject(schema)) return;

  const enumValues = schema.enum;
  if (Array.isArray(enumValues) && !enumValues.some((candidate) => candidate === value)) {
    errors.push(
      `${valuePath} must be one of ${enumValues.map((entry) => JSON.stringify(entry)).join(", ")}.`,
    );
    return;
  }

  const expectedType = schema.type;
  if (typeof expectedType === "string") {
    const matches =
      (expectedType === "object" && isPlainObject(value)) ||
      (expectedType === "array" && Array.isArray(value)) ||
      (expectedType === "string" && typeof value === "string") ||
      (expectedType === "boolean" && typeof value === "boolean") ||
      (expectedType === "number" && typeof value === "number" && Number.isFinite(value)) ||
      (expectedType === "integer" && typeof value === "number" && Number.isInteger(value));
    if (!matches) {
      const article =
        expectedType === "array" || expectedType === "object" || expectedType === "integer"
          ? "an"
          : "a";
      errors.push(`${valuePath} must be ${article} ${expectedType}.`);
      return;
    }
  }

  if (isPlainObject(value)) {
    const required = Array.isArray(schema.required) ? schema.required : [];
    for (const key of required) {
      if (typeof key !== "string") continue;
      if (!(key in value)) errors.push(`${valuePath}.${key} is required.`);
    }

    const properties = isPlainObject(schema.properties) ? schema.properties : undefined;
    const additional = schema.additionalProperties;
    for (const [key, child] of Object.entries(value)) {
      const childPath = `${valuePath}.${key}`;
      if (properties && key in properties) {
        validateSchemaValue(properties[key], child, childPath, errors);
        continue;
      }
      if (additional === false) {
        errors.push(`${childPath} is not a supported option.`);
      } else if (isPlainObject(additional)) {
        validateSchemaValue(additional, child, childPath, errors);
      }
    }
  } else if (Array.isArray(value)) {
    if (typeof schema.minItems === "number" && value.length < schema.minItems) {
      errors.push(`${valuePath} must contain at least ${schema.minItems} item(s).`);
    }
    if (typeof schema.maxItems === "number" && value.length > schema.maxItems) {
      errors.push(`${valuePath} must contain at most ${schema.maxItems} item(s).`);
    }
    if (schema.items !== undefined) {
      for (let i = 0; i < value.length; i++) {
        validateSchemaValue(schema.items, value[i], `${valuePath}[${i}]`, errors);
      }
    }
  }
}

/** Return the raw catalog option schema for a rule, if it declares one. */
export function ruleOptionSchema(ruleId: string): readonly unknown[] | undefined {
  return RULE_BY_ID.get(ruleId)?.schema;
}

/**
 * Validate one rule's configured options against its catalog schema.
 * Returns clear error messages without throwing, so callers can surface them
 * as config warnings/errors before a rule runs.
 */
export function validateRuleOptions(ruleId: string, options: unknown): RuleOptionValidationResult {
  if (options === undefined) return { valid: true, errors: [], warnings: [] };

  const errors: string[] = [];
  const schemaList = ruleOptionSchema(ruleId);
  const schema = Array.isArray(schemaList) ? schemaList[0] : undefined;
  if (schema !== undefined) {
    validateSchemaValue(schema, options, "options", errors);
  } else if (RULE_BY_ID.has(ruleId)) {
    errors.push(`Rule "${ruleId}" does not accept options.`);
  }

  if (ruleId === "no-raw-colors" && isPlainObject(options) && Array.isArray(options.contracts)) {
    for (let index = 0; index < options.contracts.length; index++) {
      const contract = options.contracts[index];
      if (!isPlainObject(contract) || typeof contract.pattern !== "string") continue;
      try {
        new RegExp(contract.pattern);
      } catch (error) {
        errors.push(
          `options.contracts[${index}].pattern is not a valid regular expression: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      }
    }
  }

  return { valid: errors.length === 0, errors, warnings: [] };
}

export function isSeverity(value: unknown): value is RuleSeverity {
  return value === "off" || value === "warn" || value === "error";
}

type ParsedSetting =
  | { valid: false }
  | { valid: true; severity: RuleSeverity; options?: unknown; hasOptions: boolean };

function parseRuleSetting(meta: RuleMeta, setting: unknown): ParsedSetting {
  if (Array.isArray(setting)) {
    if (setting.length !== 2 || !isSeverity(setting[0])) return { valid: false };
    return {
      valid: true,
      severity: setting[0],
      options: setting[1],
      hasOptions: true,
    };
  }

  if (setting === false) return { valid: true, severity: "off", hasOptions: false };
  if (setting === true) {
    return {
      valid: true,
      severity: meta.defaultSeverity === "off" ? "warn" : meta.defaultSeverity,
      hasOptions: false,
    };
  }
  if (isSeverity(setting)) return { valid: true, severity: setting, hasOptions: false };
  return { valid: false };
}

function invalidSettingMessage(id: string): string {
  return `Invalid setting for rule "${id}". Use "off", "warn", "error", false, or ["warn"|"error", options].`;
}

function unknownRuleMessage(id: string): string {
  const suggestion = nearestRuleId(id);
  return suggestion
    ? `Unknown rule "${id}". Did you mean "${suggestion}"?`
    : `Unknown rule "${id}". Run \`twlinter --rules\` to list valid rules.`;
}

function addIssue(issues: ConfigIssue[], issue: ConfigIssue): void {
  if (issue.rule !== undefined) {
    const duplicate = issues.some(
      (existing) =>
        existing.code === issue.code &&
        existing.rule === issue.rule &&
        existing.message === issue.message,
    );
    if (duplicate) return;
  }
  issues.push(issue);
}

function validateRulesObject(rules: unknown, rulesPath: string, issues: ConfigIssue[]): void {
  if (rules === undefined) return;
  if (!isPlainObject(rules)) {
    addIssue(issues, {
      severity: "error",
      code: "invalid-config",
      path: rulesPath,
      message: `Invalid config: "${rulesPath}" must be an object mapping rule ids to settings.`,
    });
    return;
  }

  for (const [id, setting] of Object.entries(rules)) {
    const meta = RULE_BY_ID.get(id);
    if (!meta) {
      addIssue(issues, {
        severity: "warning",
        code: "unknown-rule",
        rule: id,
        path: `${rulesPath}.${id}`,
        message: unknownRuleMessage(id),
      });
      continue;
    }

    const parsed = parseRuleSetting(meta, setting);
    if (!parsed.valid) {
      addIssue(issues, {
        severity: "warning",
        code: "invalid-rule-setting",
        rule: id,
        path: `${rulesPath}.${id}`,
        message: invalidSettingMessage(id),
      });
      continue;
    }

    if (parsed.hasOptions) {
      const optionValidation = validateRuleOptions(id, parsed.options);
      if (!optionValidation.valid) {
        addIssue(issues, {
          severity: "warning",
          code: "invalid-rule-options",
          rule: id,
          path: `${rulesPath}.${id}`,
          message: `Invalid options for rule "${id}": ${optionValidation.errors.join(" ")}`,
        });
      }
    }
  }
}

function validateConfigInternal(config: unknown): ConfigValidationResult {
  const issues: ConfigIssue[] = [];

  if (config === undefined || config === null) {
    return { valid: true, issues: [], warnings: [], errors: [] };
  }
  if (!isPlainObject(config)) {
    issues.push({
      severity: "error",
      code: "invalid-config",
      message: "Invalid config: configuration must be a JSON object.",
    });
    return finishValidation(issues);
  }

  for (const key of Object.keys(config)) {
    if (!TOP_LEVEL_KEYS.has(key)) {
      addIssue(issues, {
        severity: "error",
        code: "invalid-config",
        path: key,
        message: `Invalid config: unknown property "${key}".`,
      });
    }
  }

  if (config.$schema !== undefined && typeof config.$schema !== "string") {
    addIssue(issues, {
      severity: "error",
      code: "invalid-config",
      path: "$schema",
      message: 'Invalid config: "$schema" must be a string.',
    });
  }

  for (const field of ["files", "ignore"] as const) {
    const value = config[field];
    if (value === undefined) continue;
    if (!Array.isArray(value) || value.some((entry) => typeof entry !== "string")) {
      addIssue(issues, {
        severity: "error",
        code: "invalid-config",
        path: field,
        message: `Invalid config: "${field}" must be an array of glob patterns.`,
      });
    }
  }

  if (
    config.cssEntry !== undefined &&
    (typeof config.cssEntry !== "string" || config.cssEntry.trim().length === 0)
  ) {
    addIssue(issues, {
      severity: "error",
      code: "invalid-config",
      path: "cssEntry",
      message: 'Invalid config: "cssEntry" must be a non-empty string.',
    });
  }

  if (
    config.extensions !== undefined &&
    (!Array.isArray(config.extensions) ||
      config.extensions.some((entry) => typeof entry !== "string" || entry.trim().length === 0))
  ) {
    addIssue(issues, {
      severity: "error",
      code: "invalid-config",
      path: "extensions",
      message: 'Invalid config: "extensions" must be an array of extension names.',
    });
  }

  validateRulesObject(config.rules, "rules", issues);

  const overrides = config.overrides;
  if (overrides !== undefined) {
    if (!Array.isArray(overrides)) {
      addIssue(issues, {
        severity: "error",
        code: "invalid-config",
        path: "overrides",
        message: 'Invalid config: "overrides" must be an array.',
      });
    } else {
      for (let index = 0; index < overrides.length; index++) {
        const override = overrides[index];
        const overridePath = `overrides[${index}]`;
        if (!isPlainObject(override)) {
          addIssue(issues, {
            severity: "error",
            code: "invalid-config",
            path: overridePath,
            message: `Invalid config: ${overridePath} must be an object.`,
          });
          continue;
        }

        for (const key of Object.keys(override)) {
          if (!OVERRIDE_KEYS.has(key)) {
            addIssue(issues, {
              severity: "error",
              code: "invalid-config",
              path: `${overridePath}.${key}`,
              message: `Invalid config: ${overridePath} has unknown property "${key}".`,
            });
          }
        }

        if (
          !Array.isArray(override.files) ||
          override.files.some((entry) => typeof entry !== "string")
        ) {
          addIssue(issues, {
            severity: "error",
            code: "invalid-config",
            path: `${overridePath}.files`,
            message: `Invalid config: ${overridePath}.files must be an array of glob patterns.`,
          });
        }

        validateRulesObject(override.rules, `${overridePath}.rules`, issues);
      }
    }
  }

  return finishValidation(issues);
}

function finishValidation(issues: ConfigIssue[]): ConfigValidationResult {
  const warnings: string[] = [];
  const errors: string[] = [];
  for (const issue of issues) {
    if (issue.severity === "error") errors.push(issue.message);
    else warnings.push(issue.message);
  }
  return {
    valid: issues.length === 0,
    issues,
    warnings: [...new Set(warnings)],
    errors: [...new Set(errors)],
  };
}

/** Validate config structure, every rule setting, options and override. */
export function validateConfig(config?: TwlinterConfig | null): ConfigValidationResult {
  return validateConfigInternal(config);
}

function defaultSeverity(meta: RuleMeta): RuleSeverity {
  return meta.defaultSeverity satisfies RuleDefaultSeverity;
}

/**
 * Merge a user config over the catalog defaults. Unlisted rules keep their
 * default severity (so enabling a project means opting out with `"off"`),
 * matching the zero-config CLI behaviour. Base rules, overrides and options
 * are validated once and exposed as structured issues/warnings/errors.
 */
export function resolveConfig(config?: TwlinterConfig | null): ResolvedConfig {
  const validation = validateConfigInternal(config);
  const raw = isPlainObject(config) && isPlainObject(config.rules) ? config.rules : {};
  const unknownRules: string[] = [];
  const invalidRules: string[] = [];
  const all: ResolvedRule[] = [];

  for (const issue of validation.issues) {
    if (!issue.rule) continue;
    if (issue.code === "unknown-rule" && !unknownRules.includes(issue.rule)) {
      unknownRules.push(issue.rule);
    }
    if (
      (issue.code === "invalid-rule-setting" || issue.code === "invalid-rule-options") &&
      !invalidRules.includes(issue.rule)
    ) {
      invalidRules.push(issue.rule);
    }
  }

  for (const meta of RULE_CATALOG) {
    const setting = raw[meta.id];
    if (setting === undefined) {
      all.push({ meta, severity: defaultSeverity(meta), explicit: false });
      continue;
    }

    const parsed = parseRuleSetting(meta, setting);
    if (!parsed.valid) {
      all.push({ meta, severity: defaultSeverity(meta), explicit: false });
      continue;
    }

    let options = parsed.options;
    let optionErrors: string[] | undefined;
    if (parsed.hasOptions) {
      const optionValidation = validateRuleOptions(meta.id, options);
      if (!optionValidation.valid) {
        optionErrors = optionValidation.errors;
        options = undefined;
      }
    }

    all.push({
      meta,
      severity: parsed.severity,
      ...(parsed.hasOptions && options !== undefined ? { options } : {}),
      explicit: true,
      ...(optionErrors ? { optionErrors } : {}),
    });
  }

  return {
    ...validation,
    all,
    enabled: all.filter((rule) => rule.severity !== "off"),
    unknownRules,
    invalidRules,
  };
}

function isValidRawRuleSetting(setting: unknown): boolean {
  if (setting === false || setting === true || isSeverity(setting)) return true;
  return Array.isArray(setting) && setting.length === 2 && isSeverity(setting[0]);
}

/**
 * The config that applies to one file: the base rules with every matching
 * `overrides` entry merged on top, in declaration order. Relative override
 * patterns are matched against `rootDir` (default: `process.cwd()`).
 * Invalid settings in overrides are ignored so they cannot silently replace a
 * valid base setting (for example enabling a rule disabled in the base).
 */
export function configForFile(
  config: TwlinterConfig | undefined,
  file: string,
  rootDir: string = process.cwd(),
): TwlinterConfig | undefined {
  const overrides = config?.overrides;
  if (!config || !Array.isArray(overrides) || overrides.length === 0) return config;

  const root = path.resolve(rootDir);
  const relative = path.relative(root, path.resolve(root, file)).split(path.sep).join("/");

  let matched: TwlinterRulesConfig | undefined;
  for (const override of overrides) {
    if (!isPlainObject(override)) continue;
    if (!Array.isArray(override.files)) continue;
    if (
      !override.files.some(
        (pattern) => typeof pattern === "string" && matchesFilePattern(relative, pattern),
      )
    ) {
      continue;
    }

    if (!isPlainObject(override.rules)) continue;
    for (const [id, setting] of Object.entries(override.rules)) {
      const meta = RULE_BY_ID.get(id);
      if (meta) {
        if (!parseRuleSetting(meta, setting).valid) continue;
      } else if (!isValidRawRuleSetting(setting)) {
        continue;
      }
      matched = { ...matched, [id]: setting };
    }
  }

  if (!matched) return config;
  return { ...config, rules: { ...config.rules, ...matched } };
}

/** Error-severity messages from a resolved or validated config. */
export function configErrors(resolved: ResolvedConfig | ConfigValidationResult): string[] {
  return [
    ...new Set(
      resolved.issues.filter((issue) => issue.severity === "error").map((issue) => issue.message),
    ),
  ];
}

/**
 * Human-readable messages for every config warning/error (unknown ids,
 * invalid settings, invalid options, malformed structure). Deduplicated
 * while preserving order; surfaced by the CLI on stderr.
 */
export function configWarnings(resolved: ResolvedConfig | ConfigValidationResult): string[] {
  const seen = new Set<string>();
  const messages: string[] = [];
  for (const issue of resolved.issues) {
    if (seen.has(issue.message)) continue;
    seen.add(issue.message);
    messages.push(issue.message);
  }
  return messages;
}

/** Closest catalog rule id to a typo, or `null` when nothing is close. */
function nearestRuleId(id: string): string | null {
  const maxDistance = Math.max(1, Math.min(3, Math.floor(id.length / 3) + 1));
  let best: string | null = null;
  let bestDistance = maxDistance + 1;

  for (const candidate of RULE_IDS) {
    if (Math.abs(candidate.length - id.length) >= bestDistance) continue;
    const distance = editDistance(id, candidate, bestDistance - 1);
    if (distance < bestDistance) {
      best = candidate;
      bestDistance = distance;
    }
  }

  return bestDistance <= maxDistance ? best : null;
}

/** Levenshtein distance, abandoned once a row exceeds `max`. */
function editDistance(a: string, b: string, max: number): number {
  if (max < 0) return max + 1;
  if (Math.abs(a.length - b.length) > max) return max + 1;

  let previous = Array.from({ length: b.length + 1 }, (_, index) => index);
  let current = Array.from({ length: b.length + 1 }, () => 0);

  for (let i = 1; i <= a.length; i++) {
    current[0] = i;
    let rowMinimum = current[0];

    for (let j = 1; j <= b.length; j++) {
      const substitution = a[i - 1] === b[j - 1] ? 0 : 1;
      current[j] = Math.min(previous[j] + 1, current[j - 1] + 1, previous[j - 1] + substitution);
      if (current[j] < rowMinimum) rowMinimum = current[j];
    }

    if (rowMinimum > max) return max + 1;
    [previous, current] = [current, previous];
  }

  return previous[b.length];
}
