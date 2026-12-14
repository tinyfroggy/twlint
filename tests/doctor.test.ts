import { describe, it, expect, vi, afterEach } from "vitest";
import path from "node:path";

import * as designSystemAdapter from "../src/adapters/tailwind-design-system.js";
import { runDoctor } from "../src/core/doctor.js";

const V4_FIXTURE_ROOT = path.resolve(import.meta.dirname, "fixtures", "tw-v4-app");

describe("runDoctor health probe", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("marks a throwing rule as skipped with a warning instead of active", async () => {
    const real = designSystemAdapter.loadDesignSystem;
    vi.spyOn(designSystemAdapter, "loadDesignSystem").mockImplementation(async (cssEntry) => {
      const loaded = await real(cssEntry);
      const broken = Object.assign({}, loaded.designSystem as Record<string, unknown>, {
        compile: () => {
          throw new TypeError("simulated broken compile");
        },
      });
      return {
        dependencyPaths: loaded.dependencyPaths,
        designSystem: broken,
      };
    });

    const report = await runDoctor(V4_FIXTURE_ROOT);
    const cssConflict = report.rules.find((r) => r.id === "cssConflict");

    expect(cssConflict?.status).toBe("skipped");
    expect(cssConflict?.reason).toContain("rule threw:");
    expect(cssConflict?.reason).toContain("simulated broken compile");
    expect(report.warnings.some((w) => w.includes("cssConflict"))).toBe(true);
  });
});
