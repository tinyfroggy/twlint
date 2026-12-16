import path from "node:path";

import {
  createValidationState,
  validateCandidateWithResult,
  type ThemeContext,
} from "../adapters/tailwind-language-service.js";
import type { SkippedRule } from "../types.js";
import {
  resolveInstalledTailwind,
  resolveTailwindProject,
} from "../discovery/resolve-tailwind-project.js";
import { resolveProjectInputFiles } from "../discovery/resolve-inputs.js";
import { configWarnings, resolveConfig } from "../rules/config.js";
import { PALETTE_TOKENS } from "../custom-rules/color-data.js";

import type { RuleCapability, RuleDefaultSeverity } from "../rules/catalog.js";
import type { RuleSeverity, TwlinterConfig } from "../rules/config.js";
import type { TailwindProject } from "../discovery/resolve-tailwind-project.js";

export type DoctorRule = {
  id: string;
  description: string;
  capability: RuleCapability;
  severity: RuleSeverity;
  defaultSeverity: RuleDefaultSeverity;
  explicit?: boolean;
  status: "active" | "off" | "skipped" | "not-run";
  reason?: string;
};

export type DoctorReport = {
  schemaVersion?: number;
  ok: boolean;
  rootDir: string;
  tailwind: {
    version: string;
    major: number;
    entry: string | null;
  } | null;
  designSystem: {
    loaded: boolean;
    v3: boolean;
    themeColors: number;
    dependencies: number;
    themeFile: string | null;
    error: string | null;
  };
  files?: {
    matchedFiles: number;
    scannedFiles?: number;
  };
  theme?: {
    colors: string[];
    colorValues: Record<string, string>;
    spacingBase?: number;
    fontSizes: Array<[number, string]>;
    prefix?: string;
    file?: string;
  };
  rules: DoctorRule[];
  configRules?: Array<{
    id: string;
    severity: RuleSeverity;
    explicit: boolean;
    options?: unknown;
  }>;
  warnings: string[];
  errors?: string[];
};

/**
 * Report what twlint can and cannot check in this project — the "what's
 * missing" view. Never throws for a missing/broken Tailwind setup; it records
 * the reason instead so it can be shown to the user.
 */
export async function runDoctor(
  rootDir: string,
  config?: TwlinterConfig | null,
  options: { cssEntry?: string } = {},
): Promise<DoctorReport> {
  const resolved = resolveConfig(config);
  const warnings: string[] = [];
  const errors: string[] = [...configWarnings(resolved)];
  const installed = resolveInstalledTailwind(rootDir);
  let matchedFiles = 0;
  try {
    const files = await resolveProjectInputFiles(config?.files, config?.ignore, { rootDir });
    matchedFiles = files.length;
  } catch (error) {
    warnings.push(error instanceof Error ? error.message : String(error));
  }

  let project: TailwindProject | null = null;
  try {
    project = await resolveTailwindProject(rootDir, options);
  } catch (error) {
    warnings.push(error instanceof Error ? error.message : String(error));
  }

  let designSystemLoaded = false;
  let v3 = project?.version === 3;
  let theme: ThemeContext | undefined;
  let themeSnapshot: DoctorReport["theme"];
  let dependencies = 0;
  let designError: string | null = null;
  const runtimeFailures = new Map<string, SkippedRule>();

  if (project) {
    try {
      const validation = await createValidationState(project);
      designSystemLoaded = Boolean(validation.designSystem);
      v3 = project.version === 3;
      theme = validation.theme;
      const colorValues: Record<string, string> = {};
      const colorNames = new Set<string>([
        ...theme.colors,
        ...PALETTE_TOKENS,
        "black",
        "white",
        "transparent",
        "current",
      ]);
      for (const color of colorNames) {
        const value = theme.resolveColor?.(color);
        if (value) colorValues[color] = value;
      }
      themeSnapshot = {
        colors: [...theme.colors].sort(),
        colorValues,
        ...(theme.spacingBase !== undefined ? { spacingBase: theme.spacingBase } : {}),
        fontSizes: theme.fontSizes
          ? [...theme.fontSizes.entries()].sort((a, b) => a[0] - b[0])
          : [],
        ...(theme.prefix ? { prefix: theme.prefix } : {}),
        ...(theme.file ? { file: theme.file } : {}),
      };
      dependencies = countDependencies(validation.dependencyPaths);
      for (const warning of validation.warnings ?? []) warnings.push(warning);

      // Probe enabled rules on a small synthetic snippet so any rule that
      // throws against the loaded Tailwind state is reported as broken rather
      // than falsely listed as active.
      const probe = await validateCandidateWithResult(
        validation.state,
        validation.designSystem,
        {
          file: path.join(rootDir, "__twlinter_doctor_probe__.tsx"),
          text: '<div className="inline-flex block w-[100%] px-4 py-4 flex-cols bg-red-500" />',
        },
        validation.dependencyPaths,
        validation.theme,
        config ?? undefined,
        rootDir,
        validation.stylesheets,
      );
      for (const skipped of probe.skipped) {
        if (skipped.reason.startsWith("rule threw:")) {
          runtimeFailures.set(skipped.id, skipped);
          warnings.push(`Rule "${skipped.id}" failed health check (${skipped.reason})`);
          errors.push(`Rule "${skipped.id}" failed health check (${skipped.reason})`);
        }
      }
      for (const failed of probe.failedRules ?? []) {
        if (runtimeFailures.has(failed.id)) continue;
        const reason = `rule threw: ${failed.message}`;
        runtimeFailures.set(failed.id, {
          id: failed.id,
          severity: failed.severity,
          reason,
        });
        warnings.push(`Rule "${failed.id}" failed health check (${reason})`);
        errors.push(`Rule "${failed.id}" failed health check (${reason})`);
      }
    } catch (error) {
      designError = error instanceof Error ? error.message : String(error);
      warnings.push(`Could not load the Tailwind design system: ${designError}`);
    }
  }

  const hasContext = designSystemLoaded || v3;
  const setupBroken = !project || !hasContext || Boolean(designError) || runtimeFailures.size > 0;

  const rules: DoctorRule[] = resolved.all.map((rule) => {
    const base = {
      id: rule.meta.id,
      description: rule.meta.description,
      capability: rule.meta.capability,
      severity: rule.severity,
      defaultSeverity: rule.meta.defaultSeverity,
      explicit: rule.explicit,
    };

    if (matchedFiles === 0) {
      return {
        ...base,
        status: "not-run" as const,
        reason: "no files matched the scan patterns",
      };
    }

    if (rule.severity === "off") {
      return {
        ...base,
        status: "off" as const,
        reason:
          rule.meta.defaultSeverity === "off" && !rule.explicit
            ? "off by default"
            : "disabled in config",
      };
    }

    if (setupBroken && !hasContext) {
      return {
        ...base,
        status: "skipped" as const,
        reason: designError ?? "no Tailwind project context available",
      };
    }

    const failed = runtimeFailures.get(rule.meta.id);
    if (failed) {
      return { ...base, status: "skipped" as const, reason: failed.reason };
    }

    const capability = describeCapability(rule.meta.capability, {
      designSystemLoaded,
      v3,
      hasContext,
    });

    return capability.ok
      ? { ...base, status: "active" as const }
      : { ...base, status: "skipped" as const, reason: capability.reason };
  });

  return {
    schemaVersion: 1,
    ok: !setupBroken && errors.length === 0 && matchedFiles > 0,
    rootDir,
    tailwind: installed
      ? {
          version: installed.version,
          major: installed.major,
          entry: project?.version === 4 ? project.cssEntry : (project?.configPath ?? null),
        }
      : null,
    designSystem: {
      loaded: designSystemLoaded,
      v3,
      themeColors: theme?.colors.size ?? 0,
      dependencies,
      themeFile: theme?.file ?? null,
      error: designError,
    },
    files: { matchedFiles },
    ...(themeSnapshot ? { theme: themeSnapshot } : {}),
    rules,
    configRules: resolved.all.map((rule) => ({
      id: rule.meta.id,
      severity: rule.severity,
      explicit: rule.explicit,
      ...(rule.options !== undefined ? { options: rule.options } : {}),
    })),
    warnings,
    ...(errors.length > 0 ? { errors } : {}),
  };
}

function describeCapability(
  capability: RuleCapability,
  state: { designSystemLoaded: boolean; v3: boolean; hasContext: boolean },
): { ok: true } | { ok: false; reason: string } {
  switch (capability) {
    case "text":
      return { ok: true };
    case "design-system":
      if (state.designSystemLoaded) return { ok: true };
      return {
        ok: false,
        reason: state.v3
          ? "needs the Tailwind v4 design system (project uses v3)"
          : "no dynamic Tailwind design system (v4) available",
      };
    case "design-system-or-v3":
      if (state.hasContext) return { ok: true };
      return { ok: false, reason: "no Tailwind design system or v3 context available" };
    default:
      return { ok: false, reason: "unknown capability" };
  }
}

function countDependencies(dependencyPaths: Iterable<string> | undefined): number {
  if (!dependencyPaths) return 0;
  let count = 0;
  for (const _ of dependencyPaths) count++;
  return count;
}

/** Rule ids in the catalog, for `twlinter --rules`. */
export function listRules(config?: TwlinterConfig | null): DoctorRule[] {
  return resolveConfig(config).all.map((rule) => ({
    id: rule.meta.id,
    description: rule.meta.description,
    capability: rule.meta.capability,
    severity: rule.severity,
    defaultSeverity: rule.meta.defaultSeverity,
    explicit: rule.explicit,
    status: rule.severity === "off" ? "off" : "active",
  }));
}
