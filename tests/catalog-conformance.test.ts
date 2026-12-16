import { describe, expect, it } from "vitest";

import { RULE_CATALOG } from "../src/rules/catalog.js";
import { CUSTOM_RULES } from "../src/custom-rules/index.js";
import { rules as pluginRules } from "../src/plugin.js";
import { TextDocument } from "../src/core/text-document.js";
import { runRules } from "../src/rules/run.js";

describe("rule catalog conformance (F-079)", () => {
  it("registers a handler for every catalog rule in CLI and plugin paths", () => {
    for (const meta of RULE_CATALOG) {
      if (meta.capability === "text") {
        expect(CUSTOM_RULES[meta.id], `missing custom handler for ${meta.id}`).toBeTypeOf(
          "function",
        );
      }
      expect(pluginRules[meta.id], `missing plugin rule for ${meta.id}`).toBeDefined();
    }
    expect(Object.keys(CUSTOM_RULES).sort()).toEqual(
      RULE_CATALOG.filter((rule) => rule.capability === "text")
        .map((rule) => rule.id)
        .sort(),
    );
  });

  it("does not leave a catalog rule without an execution branch", async () => {
    const text = '<div className="inline-flex block p-4 p-4 w-[100%] px-4 py-4" />';
    const document = TextDocument.create("file:///conformance.tsx", "typescriptreact", 1, text);
    const fakeState = { v4: true, jitContext: { getClassOrder: () => [] } };
    const fakeDesignSystem = {
      canonicalizeCandidates: (classes: string[]) => classes,
      getClassList: () => [] as string[],
      compile: () => [],
      candidatesToAst: () => [],
      dependencies: () => [],
    };
    for (const meta of RULE_CATALOG) {
      const result = await runRules(
        {
          file: "/conformance.tsx",
          rootDir: "/",
          text,
          document,
          state: fakeState,
          designSystem: fakeDesignSystem,
          tailwindVersion: 4,
        },
        { rules: { [meta.id]: "warn" } },
      );
      const failure = result.failedRules?.find((rule) => rule.id === meta.id);
      expect(failure?.message ?? "", `rule ${meta.id} has no handler branch`).not.toContain(
        "No handler registered",
      );
      expect(
        result.ran.includes(meta.id) || result.skipped.some((rule) => rule.id === meta.id),
      ).toBe(true);
    }
  });
});
