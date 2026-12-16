import { describe, it, expect } from "vitest";
import { TextDocument } from "../src/core/text-document.js";

import { RULE_CATALOG, RULE_IDS } from "../src/rules/catalog.js";
import { configWarnings, configForFile, resolveConfig } from "../src/rules/config.js";
import { runRules } from "../src/rules/run.js";

describe("rule catalog", () => {
  it("has unique ids", () => {
    expect(new Set(RULE_IDS).size).toBe(RULE_IDS.length);
  });

  it("describes every rule", () => {
    for (const rule of RULE_CATALOG) {
      expect(rule.description.length).toBeGreaterThan(0);
      expect(rule.defaultSeverity).toMatch(/^(warn|error|off)$/);
    }
  });

  it("keeps opt-in rules off by default", () => {
    const off = RULE_CATALOG.filter((rule) => rule.defaultSeverity === "off").map(
      (rule) => rule.id,
    );
    expect(off).toEqual([
      "no-arbitrary-values",
      "prefer-logical-properties",
      "no-inline-styles",
      "no-restricted-classes",
    ]);
  });
});

describe("configForFile", () => {
  const cwd = process.cwd();
  const base = {
    rules: { "no-raw-colors": "warn" as const },
    overrides: [
      {
        files: ["**/*.test.tsx"],
        rules: { "no-raw-colors": "off" as const, "no-magic-spacing": "error" as const },
      },
      { files: ["src/legacy/**"], rules: { "no-raw-colors": "error" as const } },
    ],
  };

  it("returns the base config unchanged when no override matches", () => {
    expect(configForFile(base, `${cwd}/src/app.tsx`)).toBe(base);
  });

  it("merges the matching override over the base rules", () => {
    expect(configForFile(base, `${cwd}/src/app.test.tsx`)?.rules).toEqual({
      "no-raw-colors": "off",
      "no-magic-spacing": "error",
    });
  });

  it("applies every matching override in order", () => {
    expect(configForFile(base, `${cwd}/src/legacy/app.test.tsx`)?.rules).toEqual({
      "no-raw-colors": "error",
      "no-magic-spacing": "error",
    });
  });

  it("ignores malformed overrides", () => {
    const config = { overrides: [{ files: "src/**" }, null] } as never;
    expect(configForFile(config, `${cwd}/src/app.tsx`)).toBe(config);
  });

  it("handles a config without overrides", () => {
    expect(configForFile({ rules: {} }, `${cwd}/src/app.tsx`)).toEqual({ rules: {} });
    expect(configForFile(undefined, `${cwd}/src/app.tsx`)).toBeUndefined();
  });
});

describe("resolveConfig", () => {
  it("enables every rule at its default severity with no config", () => {
    const resolved = resolveConfig();
    const enabledDefaults = RULE_CATALOG.filter((rule) => rule.defaultSeverity !== "off");
    expect(resolved.enabled).toHaveLength(enabledDefaults.length);
    expect(resolved.enabled.every((rule) => rule.severity !== "off")).toBe(true);
    expect(resolved.all).toHaveLength(RULE_CATALOG.length);
  });

  it("turns a rule off", () => {
    const resolved = resolveConfig({ rules: { "no-raw-colors": "off" } });
    const rule = resolved.all.find((entry) => entry.meta.id === "no-raw-colors");
    expect(rule?.severity).toBe("off");
    expect(resolved.enabled.some((entry) => entry.meta.id === "no-raw-colors")).toBe(false);
  });

  it("accepts error severity with options", () => {
    const resolved = resolveConfig({
      rules: { "no-raw-colors": ["error", { allow: ["bg-amber-100"] }] },
    });
    const rule = resolved.all.find((entry) => entry.meta.id === "no-raw-colors");
    expect(rule?.severity).toBe("error");
    expect(rule?.options).toEqual({ allow: ["bg-amber-100"] });
    expect(rule?.explicit).toBe(true);
  });

  it("reports unknown and invalid rules", () => {
    const resolved = resolveConfig({
      rules: {
        "not-a-rule": "warn",
        // @ts-expect-error deliberately invalid severity
        "no-raw-colors": "loud",
      },
    });
    expect(resolved.unknownRules).toContain("not-a-rule");
    expect(resolved.invalidRules).toContain("no-raw-colors");
  });
});

describe("configWarnings", () => {
  it("suggests the closest rule id for a typo", () => {
    const warnings = configWarnings(resolveConfig({ rules: { "no-magic-spcing": "error" } }));
    expect(warnings).toEqual(['Unknown rule "no-magic-spcing". Did you mean "no-magic-spacing"?']);
  });

  it("points at `--rules` when nothing is close", () => {
    const warnings = configWarnings(resolveConfig({ rules: { totally_unrelated: "warn" } }));
    expect(warnings[0]).toContain('Unknown rule "totally_unrelated".');
    expect(warnings[0]).toContain("twlinter --rules");
  });

  it("explains an invalid severity", () => {
    const warnings = configWarnings(
      // @ts-expect-error deliberately invalid severity
      resolveConfig({ rules: { "no-raw-colors": "loud" } }),
    );
    expect(warnings).toEqual([
      'Invalid setting for rule "no-raw-colors". Use "off", "warn", "error", false, or ["warn"|"error", options].',
    ]);
  });

  it("stays silent for a valid config", () => {
    expect(configWarnings(resolveConfig({ rules: { "no-raw-colors": "off" } }))).toEqual([]);
  });
});

describe("runRules", () => {
  const document = TextDocument.create("file:///test.tsx", "typescriptreact", 1, "x");

  it("skips design-system rules when no design system is available", async () => {
    const result = await runRules(
      {
        file: "/test.tsx",
        text: "x",
        document,
        state: undefined,
        designSystem: undefined,
        tailwindVersion: 4,
      },
      { rules: { suggestCanonicalClasses: "warn" } },
    );

    expect(result.ran).not.toContain("suggestCanonicalClasses");
    expect(result.skipped.map((rule) => rule.id)).toContain("suggestCanonicalClasses");
  });

  it("runs text rules without any design system", async () => {
    const result = await runRules(
      {
        file: "/test.tsx",
        text: '<div className="p-4 p-4" />',
        document,
        state: undefined,
        designSystem: undefined,
        tailwindVersion: 4,
      },
      { rules: { "no-duplicate-utilities": "error" } },
    );

    expect(result.ran).toContain("no-duplicate-utilities");
    expect(result.diagnostics).toHaveLength(1);
    expect(result.diagnostics[0]?.severity).toBe("error");
  });

  it("records throwing rules in skipped instead of swallowing the error", async () => {
    const throwingDoc = TextDocument.create(
      "file:///test.tsx",
      "typescriptreact",
      1,
      '<div className="inline-flex block" />',
    );
    const brokenDesignSystem = {
      canonicalizeCandidates: () => {
        throw new Error("boom in canonicalizeCandidates");
      },
    };

    const result = await runRules(
      {
        file: "/test.tsx",
        text: throwingDoc.getText(),
        document: throwingDoc,
        state: { v4: true, designSystem: brokenDesignSystem },
        designSystem: brokenDesignSystem,
        tailwindVersion: 4,
      },
      { rules: { "shorthand-classes": "warn" } },
    );

    expect(result.ran).not.toContain("shorthand-classes");
    expect(result.skipped).toContainEqual({
      id: "shorthand-classes",
      severity: "warn",
      reason: "rule threw: boom in canonicalizeCandidates",
    });
  });

  it("skips v4-only rules on Tailwind v3 projects", async () => {
    const result = await runRules(
      {
        file: "/test.tsx",
        text: '<div className="w-[100%]" />',
        document,
        state: { v4: false },
        designSystem: undefined,
        tailwindVersion: 3,
      },
      { rules: { suggestCanonicalClasses: "warn", usedBlocklistedClass: "warn" } },
    );

    expect(result.ran).not.toContain("suggestCanonicalClasses");
    expect(result.ran).not.toContain("usedBlocklistedClass");
    expect(result.skipped.map((r) => r.id)).toEqual(
      expect.arrayContaining(["suggestCanonicalClasses", "usedBlocklistedClass"]),
    );
  });
});
