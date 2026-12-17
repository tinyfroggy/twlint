import path from "node:path";
import type { TextDocument } from "../core/text-document.js";

import { CUSTOM_RULES, createRuleExtractionCache } from "../custom-rules/index.js";
import { doValidate } from "../adapters/tailwind-language-service-api.js";
import { getCanonicalClassDiagnostics } from "../core/canonical-classes.js";
import { getShorthandClassDiagnostics } from "../core/shorthand-classes.js";
import { getUnknownClassDiagnostics } from "../core/unknown-classes.js";
import { isUndeclaredColorToken } from "../custom-rules/index.js";

import { resolveConfig } from "./config.js";
import { normalizeExtensionSetting } from "./extension.js";

import type {
  ClassPolicy,
  CustomRuleOptions,
  NoRawColorsPolicy,
  RuleExtractionCache,
} from "../custom-rules/index.js";
import type { Diagnostic, FailedRule, SkippedRule } from "../types.js";
import type { ResolvedConfig, ResolvedRule, TwlinterConfig } from "./config.js";
import type { ThemeContext } from "../adapters/tailwind-language-service.js";
import type { CustomRuleExtension } from "./extension.js";

export type RuleRunContext = {
  /** Absolute path of the file being checked. */
  file: string;
  /** Project root used for reported relative paths and rule config. */
  rootDir?: string;
  text: string;
  document: TextDocument;
  state: unknown;
  designSystem: unknown;
  dependencyPaths?: Iterable<string>;
  theme?: ThemeContext;
  tailwindVersion: 3 | 4;
  /** Already-read CSS contents from the design-system loader. */
  stylesheets?: Map<string, string>;
  /** Optional per-file extraction cache shared by all rules for this file. */
  extractionCache?: unknown;
  /** Additional programmatic rules supplied by an embedder. */
  customRules?: CustomRuleExtension[];
};

export type RunResult = {
  diagnostics: Diagnostic[];
  ran: string[];
  skipped: SkippedRule[];
  failedRules?: FailedRule[];
  suppressedCount?: number;
};

const LANGUAGE_SERVICE_RULES = new Set(["cssConflict", "usedBlocklistedClass"]);

/**
 * Run every enabled rule against one file. Rules whose capability the context
 * cannot satisfy are skipped and reported, so the CLI can explain exactly what
 * is missing instead of silently producing fewer diagnostics.
 */
export async function runRules(
  ctx: RuleRunContext,
  config?: TwlinterConfig | null,
): Promise<RunResult> {
  const resolved = resolveConfig(config);
  return runResolvedRules(ctx, resolved, config);
}

export async function runResolvedRules(
  ctx: RuleRunContext,
  resolved: ResolvedConfig,
  rawConfig?: TwlinterConfig | null,
): Promise<RunResult> {
  if (!ctx.extractionCache) {
    ctx.extractionCache = createRuleExtractionCache(ctx.text, ctx.file);
  }
  const diagnostics: Diagnostic[] = [];
  const ran: string[] = [];
  const skipped: SkippedRule[] = [];
  const failedRules: FailedRule[] = [];

  for (const rule of resolved.enabled) {
    const capability = capabilityFor(rule, ctx);
    if (!capability.ok) {
      skipped.push({
        id: rule.meta.id,
        severity: rule.severity === "error" ? "error" : "warn",
        reason: capability.reason,
      });
      continue;
    }

    let produced: Diagnostic[];
    try {
      produced = await runRule(rule, ctx);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const severity = rule.severity === "error" ? "error" : "warn";
      failedRules.push({ id: rule.meta.id, severity, message });
      skipped.push({
        id: rule.meta.id,
        severity,
        reason: `rule threw: ${message}`,
      });
      continue;
    }

    ran.push(rule.meta.id);
    for (const diagnostic of produced) {
      diagnostics.push(normalizeDiagnostic(diagnostic, rule, ctx));
    }
  }

  for (const extension of ctx.customRules ?? []) {
    const id = extension.meta.id;
    if (resolved.all.some((rule) => rule.meta.id === id)) continue;
    const setting = normalizeExtensionSetting(extension.meta, rawConfig?.rules?.[id]);
    if (setting.severity === "off") continue;
    if (extension.meta.capability !== "text") {
      skipped.push({
        id,
        severity: setting.severity === "error" ? "error" : "warn",
        reason: `custom rule capability "${extension.meta.capability}" requires text`,
      });
      continue;
    }
    try {
      const produced = extension.check(ctx.text, ctx.file, setting.options);
      ran.push(id);
      for (const diagnostic of produced) {
        diagnostics.push(
          normalizeDiagnostic(
            { ...diagnostic, rule: diagnostic.rule || id },
            {
              meta: extension.meta,
              severity: setting.severity,
              explicit: true,
              options: setting.options,
            },
            ctx,
          ),
        );
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const severity = setting.severity === "error" ? "error" : "warn";
      failedRules.push({ id, severity, message });
      skipped.push({ id, severity, reason: `rule threw: ${message}` });
    }
  }

  return {
    diagnostics,
    ran,
    skipped,
    ...(failedRules.length > 0 ? { failedRules } : {}),
  };
}

function normalizeDiagnostic(
  diagnostic: Diagnostic,
  rule: ResolvedRule,
  ctx: RuleRunContext,
): Diagnostic {
  const rootDir = ctx.rootDir ?? process.cwd();
  // Every rule diagnostic belongs to the candidate being validated; report
  // its path relative to the project root regardless of how an individual
  // rule formatted it.
  const file = path.relative(rootDir, ctx.file).split(path.sep).join("/");
  const severity = rule.severity === "error" ? "error" : "warning";
  const fix = diagnostic.fix ? withFixPositions(diagnostic.fix, ctx) : undefined;
  return {
    ...diagnostic,
    file,
    severity,
    ...(fix ? { fix } : {}),
    ...(fix || diagnostic.edits
      ? { applicable: diagnostic.applicable ?? Boolean(fix || diagnostic.edits?.length) }
      : {}),
  };
}

function withFixPositions(
  fix: NonNullable<Diagnostic["fix"]>,
  ctx: RuleRunContext,
): NonNullable<Diagnostic["fix"]> {
  if (
    fix.startLine !== undefined &&
    fix.startColumn !== undefined &&
    fix.endLine !== undefined &&
    fix.endColumn !== undefined
  ) {
    return fix;
  }
  const start = ctx.document.positionAt(fix.range[0]);
  const end = ctx.document.positionAt(fix.range[1]);
  return {
    ...fix,
    startLine: start.line + 1,
    startColumn: start.character + 1,
    endLine: end.line + 1,
    endColumn: end.character + 1,
  };
}

async function runRule(rule: ResolvedRule, ctx: RuleRunContext): Promise<Diagnostic[]> {
  const { id } = rule.meta;

  if (rule.meta.capability === "text") {
    const check = CUSTOM_RULES[id];
    if (!check) throw new Error(`No handler registered for rule "${id}"`);
    return check(ctx.text, ctx.file, buildCustomOptions(id, rule, ctx));
  }

  if (id === "suggestCanonicalClasses") {
    return getCanonicalClassDiagnostics(ctx);
  }

  if (LANGUAGE_SERVICE_RULES.has(id)) {
    return runLanguageServiceRule(id, ctx);
  }

  switch (id) {
    case "shorthand-classes":
      return getShorthandClassDiagnostics(ctx.designSystem, ctx.document, ctx.file, {
        rootDir: ctx.rootDir,
        text: ctx.text,
      });
    case "no-unknown-classes":
      return getUnknownClassDiagnostics(ctx.state, ctx.designSystem, ctx.document, ctx.file, {
        dependencyPaths: ctx.dependencyPaths,
        cssContents: ctx.stylesheets,
        rootDir: ctx.rootDir,
        ownsColorToken: (token) => isUndeclaredColorToken(token, buildCustomOptions(id, rule, ctx)),
      });
    default:
      throw new Error(`No handler registered for rule "${id}"`);
  }
}

async function runLanguageServiceRule(id: string, ctx: RuleRunContext): Promise<Diagnostic[]> {
  const raw = (await doValidate(ctx.state, ctx.document, [id])) as Array<{
    message: string;
    range: {
      start: { line: number; character: number };
      end?: { line: number; character: number };
    };
    code?: string;
    suggestions?: string[];
  }>;
  const rootDir = ctx.rootDir ?? process.cwd();
  const relative = path
    .relative(rootDir, path.resolve(rootDir, ctx.file))
    .split(path.sep)
    .join("/");

  return raw.map((diagnostic) => ({
    file: relative,
    line: diagnostic.range.start.line + 1,
    column: diagnostic.range.start.character + 1,
    ...(diagnostic.range.end
      ? {
          endLine: diagnostic.range.end.line + 1,
          endColumn: diagnostic.range.end.character + 1,
        }
      : {}),
    severity: "warning" as const,
    rule: typeof diagnostic.code === "string" ? diagnostic.code : id,
    message: diagnostic.message,
    ...(diagnostic.suggestions ? { suggestions: diagnostic.suggestions } : {}),
    source: "tw",
  }));
}

function buildCustomOptions(
  id: string,
  rule: ResolvedRule,
  ctx: RuleRunContext,
): CustomRuleOptions {
  const options: CustomRuleOptions = {
    tailwindVersion: ctx.tailwindVersion,
    rootDir: ctx.rootDir,
    themeColors: ctx.theme?.colors,
    spacingBase: ctx.theme?.spacingBase,
    fontSizes: ctx.theme?.fontSizes,
    themeFile: ctx.theme?.file,
    prefix: ctx.theme?.prefix,
    resolveColor: ctx.theme?.resolveColor,
    classifyClass: ctx.theme?.classifyClass,
    cache: ctx.extractionCache as RuleExtractionCache | undefined,
  };

  if (id === "no-raw-colors" && rule.options !== undefined) {
    options.noRawColors = rule.options as NoRawColorsPolicy;
  }

  if (id === "no-arbitrary-values" && rule.options !== undefined) {
    options.noArbitraryValues = rule.options as ClassPolicy;
  }

  if (id === "no-restricted-classes" && rule.options !== undefined) {
    options.noRestrictedClasses = rule.options as ClassPolicy;
  }

  return options;
}

function capabilityFor(
  rule: ResolvedRule,
  ctx: RuleRunContext,
): { ok: true } | { ok: false; reason: string } {
  switch (rule.meta.capability) {
    case "text":
      return { ok: true };
    case "design-system":
      if (ctx.designSystem) return { ok: true };
      return {
        ok: false,
        reason:
          ctx.tailwindVersion === 3
            ? "needs the Tailwind v4 design system (project uses v3)"
            : "no Tailwind design system available",
      };
    case "design-system-or-v3":
      if (ctx.designSystem || ctx.state) return { ok: true };
      return { ok: false, reason: "no Tailwind design system or v3 context available" };
    default:
      return { ok: false, reason: "unknown capability" };
  }
}
