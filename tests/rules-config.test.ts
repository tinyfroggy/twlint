import { describe, it, expect } from "vitest";
import { TextDocument } from "../src/core/text-document.js";

import { RULE_CATALOG, RULE_IDS } from "../src/rules/catalog.js";
import {
  configWarnings,
  configForFile,
  resolveConfig,
  validateConfig,
  validateRuleOptions,
} from "../src/rules/config.js";
import { runRules } from "../src/rules/run.js";
import { CUSTOM_RULES } from "../src/custom-rules/index.js";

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

describe("boolean and option config normalization", () => {
  it("accepts boolean true as enabling at the catalog/default warn severity", () => {
    const raw = resolveConfig({
      rules: {
        "no-raw-colors": true,
        "no-inline-styles": true,
      },
    });
    const rawRule = raw.all.find((rule) => rule.meta.id === "no-raw-colors");
    const offRule = raw.all.find((rule) => rule.meta.id === "no-inline-styles");
    expect(rawRule?.severity).toBe("warn");
    expect(rawRule?.explicit).toBe(true);
    expect(offRule?.severity).toBe("warn");
    expect(rawRule?.explicit).toBe(true);
    expect(raw.invalidRules).toEqual([]);
    expect(configWarnings(raw)).toEqual([]);
  });

  it("treats false as off and rejects boolean true inside array settings", () => {
    const off = resolveConfig({ rules: { "no-raw-colors": false } });
    expect(off.all.find((rule) => rule.meta.id === "no-raw-colors")?.severity).toBe("off");
    const invalid = resolveConfig({
      // @ts-expect-error invalid array severity
      rules: { "no-raw-colors": [true, {}] },
    });
    expect(invalid.invalidRules).toContain("no-raw-colors");
    expect(configWarnings(invalid).join("\n")).toContain("Invalid setting for rule");
  });

  it("validates no-raw-colors option types", () => {
    const valid = validateRuleOptions("no-raw-colors", {
      allow: ["bg-red-100"],
      deny: ["bg-blue-*"],
      message: "No {{className}}",
      scanAllStrings: true,
      mergeFunctions: ["merge"],
      variantFunctions: ["variants"],
      contracts: [{ pattern: "^Badge$", allow: ["bg-*"], deny: ["bg-red-500"], message: "bad" }],
    });
    expect(valid.valid).toBe(true);
    expect(valid.errors).toEqual([]);

    const badAllow = validateRuleOptions("no-raw-colors", { allow: "bg-red-100" });
    expect(badAllow.valid).toBe(false);
    expect(badAllow.errors.join(" ")).toContain("options.allow must be an array");

    const badDeny = validateRuleOptions("no-raw-colors", { deny: [123] });
    expect(badDeny.errors.join(" ")).toContain("options.deny[0] must be a string");

    const badMessage = validateRuleOptions("no-raw-colors", { message: 123 });
    expect(badMessage.errors.join(" ")).toContain("options.message must be a string");

    const badContracts = validateRuleOptions("no-raw-colors", { contracts: "Badge" });
    expect(badContracts.errors.join(" ")).toContain("options.contracts must be an array");

    const missingPattern = validateRuleOptions("no-raw-colors", {
      contracts: [{ allow: ["bg-*"] }],
    });
    expect(missingPattern.errors.join(" ")).toContain("options.contracts[0].pattern is required");

    const badContractType = validateRuleOptions("no-raw-colors", {
      contracts: [{ pattern: "^Badge$", allow: "bg-*" }],
    });
    expect(badContractType.errors.join(" ")).toContain(
      "options.contracts[0].allow must be an array",
    );

    const badRegex = validateRuleOptions("no-raw-colors", {
      contracts: [{ pattern: "[" }],
    });
    expect(badRegex.errors.join(" ")).toContain("not a valid regular expression");

    const unknownOption = validateRuleOptions("no-raw-colors", { unknown: true });
    expect(unknownOption.errors.join(" ")).toContain("options.unknown is not a supported option");
  });

  it("validates class policy option types", () => {
    expect(
      validateRuleOptions("no-arbitrary-values", { allow: ["p-*"], deny: [], message: "x" }).valid,
    ).toBe(true);
    expect(validateRuleOptions("no-arbitrary-values", { allow: "p-*" }).valid).toBe(false);
    expect(validateRuleOptions("no-restricted-classes", { deny: [42] }).errors.join(" ")).toContain(
      "options.deny[0] must be a string",
    );
    expect(validateRuleOptions("no-restricted-classes", { message: ["x"] }).valid).toBe(false);
  });

  it("surfaces invalid rule options through config warnings and drops them from execution", () => {
    const resolved = resolveConfig({
      rules: {
        "no-raw-colors": ["error", { allow: "bg-red-100" }],
      },
    });
    expect(resolved.invalidRules).toContain("no-raw-colors");
    expect(configWarnings(resolved).join("\n")).toContain(
      'Invalid options for rule "no-raw-colors"',
    );
    const rule = resolved.all.find((entry) => entry.meta.id === "no-raw-colors");
    expect(rule?.severity).toBe("error");
    expect(rule?.options).toBeUndefined();
    expect(rule?.optionErrors?.length).toBeGreaterThan(0);
  });
});

describe("config validation and overrides", () => {
  it("validates files/ignore/overrides types as errors instead of scanning zero files", () => {
    const validation = validateConfig({
      // @ts-expect-error deliberately invalid config types
      files: "src/**",
      ignore: { pattern: "dist/**" },
      overrides: [{ files: "src/**" }],
    });
    expect(validation.valid).toBe(false);
    expect(validation.errors.join("\n")).toContain('"files" must be an array of glob patterns');
    expect(validation.errors.join("\n")).toContain('"ignore" must be an array of glob patterns');
    expect(validation.errors.join("\n")).toContain("overrides[0].files must be an array");
    expect(configWarnings(validation).join("\n")).toContain('"files" must be an array');
  });

  it("rejects unknown top-level properties and malformed cssEntry/extensions", () => {
    const validation = validateConfig({
      // @ts-expect-error unknown property
      typoKey: true,
      cssEntry: 42,
      extensions: "tsx",
    });
    expect(validation.valid).toBe(false);
    expect(validation.errors.join("\n")).toContain('unknown property "typoKey"');
    expect(validation.errors.join("\n")).toContain('"cssEntry" must be a non-empty string');
    expect(validation.errors.join("\n")).toContain('"extensions" must be an array');
    expect(validateConfig({ cssEntry: "src/app.css", extensions: ["tsx"] }).valid).toBe(true);
  });

  it("validates overrides and deduplicates rule warnings once", () => {
    const resolved = resolveConfig({
      rules: { "no-raw-colors": "off" },
      overrides: [
        {
          files: ["src/**"],
          rules: {
            "no-raw-colors": "loud" as never,
            "no-raw-colorz": "warn",
            "no-duplicate-utilities": ["error", { nope: true }],
          },
        },
        {
          files: ["tests/**"],
          rules: { "no-raw-colorz": "error" },
        },
      ],
    });

    expect(resolved.unknownRules).toContain("no-raw-colorz");
    expect(resolved.invalidRules).toEqual(
      expect.arrayContaining(["no-raw-colors", "no-duplicate-utilities"]),
    );
    const unknownWarnings = resolved.warnings.filter((warning) =>
      warning.includes('Unknown rule "no-raw-colorz"'),
    );
    expect(unknownWarnings).toHaveLength(1);
    expect(resolved.warnings.join("\n")).toContain('Invalid setting for rule "no-raw-colors"');
    expect(resolved.warnings.join("\n")).toContain(
      'Invalid options for rule "no-duplicate-utilities"',
    );
  });

  it("applies overrides relative to the explicit rootDir, not process.cwd()", () => {
    const config = {
      rules: { "no-raw-colors": "off" as const },
      overrides: [{ files: ["src/**"], rules: { "no-raw-colors": "error" as const } }],
    };
    const root = "/tmp/twlinter-project-b";
    const matched = configForFile(config, `${root}/src/app.tsx`, root);
    expect(matched?.rules?.["no-raw-colors"]).toBe("error");
    const unmatched = configForFile(config, `${root}/other/app.tsx`, root);
    expect(unmatched).toBe(config);
  });

  it("does not let an invalid override setting silently enable a base-off rule", () => {
    const config = {
      rules: { "no-raw-colors": "off" as const },
      overrides: [
        {
          files: ["src/**"],
          rules: { "no-raw-colors": "loud" as never },
        },
      ],
    };
    const merged = configForFile(config, "/tmp/project/src/app.tsx", "/tmp/project");
    expect(merged).toBe(config);
    expect(resolveConfig(merged).all.find((r) => r.meta.id === "no-raw-colors")?.severity).toBe(
      "off",
    );
  });

  it("drops invalid options in an override while preserving its valid severity", () => {
    const config = {
      rules: { "no-raw-colors": "off" as const },
      overrides: [
        {
          files: ["src/**"],
          rules: {
            "no-raw-colors": ["error", { allow: "bg-red-100" }] as unknown as ["error", unknown],
          },
        },
      ],
    };
    const merged = configForFile(config, "/tmp/project/src/app.tsx", "/tmp/project");
    const resolved = resolveConfig(merged);
    const rule = resolved.all.find((r) => r.meta.id === "no-raw-colors");
    expect(rule?.severity).toBe("error");
    expect(rule?.options).toBeUndefined();
    expect(resolved.warnings.join("\n")).toContain('Invalid options for rule "no-raw-colors"');
  });

  it("surfaces field-path errors for malformed override entries", () => {
    const validation = validateConfig({
      overrides: [
        // @ts-expect-error malformed entry
        null,
        // @ts-expect-error missing files
        { rules: {} },
        { files: ["src/**"], extra: true },
      ],
    });
    expect(validation.errors.join("\n")).toContain("overrides[0] must be an object");
    expect(validation.errors.join("\n")).toContain("overrides[1].files must be an array");
    expect(validation.errors.join("\n")).toContain('unknown property "extra"');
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

  it("records throwing rules in skipped/failed instead of swallowing the error", async () => {
    const throwingDoc = TextDocument.create(
      "file:///test.tsx",
      "typescriptreact",
      1,
      '<div className="p-4 p-4" />',
    );
    const original = CUSTOM_RULES["no-duplicate-utilities"]!;
    CUSTOM_RULES["no-duplicate-utilities"] = () => {
      throw new Error("boom in custom rule");
    };
    try {
      const result = await runRules(
        {
          file: "/test.tsx",
          text: throwingDoc.getText(),
          document: throwingDoc,
          state: { v4: true },
          designSystem: undefined,
          tailwindVersion: 4,
        },
        { rules: { "no-duplicate-utilities": "error" } },
      );

      expect(result.ran).not.toContain("no-duplicate-utilities");
      expect(result.skipped).toContainEqual({
        id: "no-duplicate-utilities",
        severity: "error",
        reason: "rule threw: boom in custom rule",
      });
      expect(result.failedRules).toContainEqual({
        id: "no-duplicate-utilities",
        severity: "error",
        message: "boom in custom rule",
      });
    } finally {
      CUSTOM_RULES["no-duplicate-utilities"] = original;
    }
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
