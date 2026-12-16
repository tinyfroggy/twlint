import type { RuleMeta } from "./catalog.js";
import type { Diagnostic } from "../types.js";

export type CustomRuleOptions = Record<string, unknown>;

/**
 * A programmatic extension rule. `check` receives the same text/file inputs
 * as built-in custom rules and returns diagnostics. Custom rules are trusted
 * local code; they are only accepted through the programmatic API so the CLI
 * config file can never execute arbitrary modules implicitly.
 */
export type CustomRuleExtension = {
  meta: RuleMeta;
  check: (text: string, file: string, options?: CustomRuleOptions) => Diagnostic[];
};

export function normalizeExtensionSetting(
  meta: RuleMeta,
  raw: unknown,
): { severity: "off" | "warn" | "error"; options?: CustomRuleOptions } {
  const fallback = meta.defaultSeverity === "off" ? "warn" : meta.defaultSeverity;
  if (raw === undefined) return { severity: meta.defaultSeverity };
  if (raw === false) return { severity: "off" };
  if (raw === true) return { severity: fallback };
  if (raw === "off" || raw === "warn" || raw === "error") return { severity: raw };
  if (Array.isArray(raw) && raw.length === 2) {
    const [severity, options] = raw;
    if (severity === "off" || severity === "warn" || severity === "error") {
      return {
        severity,
        ...(typeof options === "object" && options !== null && !Array.isArray(options)
          ? { options: options as CustomRuleOptions }
          : {}),
      };
    }
  }
  return { severity: meta.defaultSeverity };
}
