import { describe, it, expect, beforeAll } from "vitest";
import { mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";

import {
  createValidationState,
  validateCandidateWithResult,
} from "../src/adapters/tailwind-language-service.js";
import { RULE_IDS } from "../src/rules/catalog.js";
import { resolveConfig } from "../src/rules/config.js";
import { runDoctor } from "../src/core/doctor.js";

const require = createRequire(import.meta.url);
const TAILWIND_V3_DIR = path.dirname(require.resolve("tailwindcss-v3/package.json"));
const V4_FIXTURE_ROOT = path.resolve(import.meta.dirname, "fixtures", "tw-v4-app");
const V4_CSS_ENTRY = path.join(V4_FIXTURE_ROOT, "src", "app.css");
const V4_PROJECT = { version: 4, rootDir: V4_FIXTURE_ROOT, cssEntry: V4_CSS_ENTRY } as const;

async function withTempDir(prefix: string, fn: (dir: string) => Promise<void>) {
  const dir = path.join(os.tmpdir(), `${prefix}-${Math.random().toString(36).slice(2)}`);
  await mkdir(dir, { recursive: true });
  try {
    await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

describe("Tailwind v4 end-to-end rule execution", () => {
  let state: Awaited<ReturnType<typeof createValidationState>>["state"];
  let designSystem: Awaited<ReturnType<typeof createValidationState>>["designSystem"];
  let dependencyPaths: Awaited<ReturnType<typeof createValidationState>>["dependencyPaths"];
  let theme: Awaited<ReturnType<typeof createValidationState>>["theme"];

  beforeAll(async () => {
    ({ state, designSystem, dependencyPaths, theme } = await createValidationState(V4_PROJECT));
  });

  it("runs every catalog rule on Tailwind v4 with zero skipped or throwing rules", async () => {
    const result = await validateCandidateWithResult(
      state,
      designSystem,
      {
        file: path.join(V4_FIXTURE_ROOT, "src", "probe.tsx"),
        text: '<div className="inline-flex block w-[100%] px-4 py-4 flex-cols bg-red-500" />',
      },
      dependencyPaths,
      theme,
    );

    expect(result.skipped).toEqual([]);
    expect([...result.ran].sort()).toEqual(
      resolveConfig()
        .enabled.map((rule) => rule.meta.id)
        .sort(),
    );
  });

  it("reports cssConflict on both sides of inline-flex block", async () => {
    const result = await validateCandidateWithResult(
      state,
      designSystem,
      {
        file: path.join(V4_FIXTURE_ROOT, "src", "conflict.tsx"),
        text: '<div className="inline-flex block" />',
      },
      dependencyPaths,
      theme,
    );

    const conflicts = result.diagnostics.filter((d) => d.rule === "cssConflict");
    expect(conflicts).toHaveLength(2);
    expect(conflicts[0].message).toContain("'inline-flex'");
    expect(conflicts[0].message).toContain("'block'");
    expect(conflicts[1].message).toContain("'block'");
    expect(conflicts[1].message).toContain("'inline-flex'");
  });

  it("reports cssConflict for conflicting padding utilities (p-4 p-2)", async () => {
    const result = await validateCandidateWithResult(
      state,
      designSystem,
      {
        file: path.join(V4_FIXTURE_ROOT, "src", "padding-conflict.tsx"),
        text: '<div className="p-4 p-2" />',
      },
      dependencyPaths,
      theme,
    );

    const conflicts = result.diagnostics.filter((d) => d.rule === "cssConflict");
    expect(conflicts).toHaveLength(2);
    expect(conflicts.map((d) => d.message).join("\n")).toContain("'p-4'");
    expect(conflicts.map((d) => d.message).join("\n")).toContain("'p-2'");
  });

  it("reports shorthand collapses without empty trailing 'with ' and ignores conflicts", async () => {
    const result = await validateCandidateWithResult(
      state,
      designSystem,
      {
        file: path.join(V4_FIXTURE_ROOT, "src", "shorthand.tsx"),
        text: '<div className="inline-flex block px-4 py-4" />',
      },
      dependencyPaths,
      theme,
    );

    const shorthand = result.diagnostics.filter((d) => d.rule === "shorthand-classes");
    expect(shorthand).toHaveLength(1);
    expect(shorthand[0].message).toBe("Replace `px-4 py-4` with `p-4`");
    expect(shorthand[0].message).not.toMatch(/with\s*$/);
  });

  it("reports usedBlocklistedClass for classes excluded via @source not inline()", async () => {
    await withTempDir("tw-v4-blocklist", async (dir) => {
      const cssEntry = path.join(dir, "src", "app.css");
      await mkdir(path.dirname(cssEntry), { recursive: true });
      await writeFile(
        cssEntry,
        ['@import "tailwindcss";', '@source not inline("bg-red-500");'].join("\n"),
        "utf8",
      );

      const loaded = await createValidationState({
        version: 4,
        rootDir: dir,
        cssEntry,
      });

      const result = await validateCandidateWithResult(
        loaded.state,
        loaded.designSystem,
        {
          file: path.join(dir, "src", "app.tsx"),
          text: '<div className="bg-red-500 flex" />',
        },
        loaded.dependencyPaths,
        loaded.theme,
      );

      expect(result.skipped).toEqual([]);
      const blocked = result.diagnostics.filter((d) => d.rule === "usedBlocklistedClass");
      expect(blocked).toHaveLength(1);
      expect(blocked[0].message).toContain("bg-red-500");
    });
  });

  it("doctor reports every enabled rule active and no warnings on Tailwind v4", async () => {
    const report = await runDoctor(V4_FIXTURE_ROOT);
    expect(report.designSystem.loaded).toBe(true);
    expect(report.warnings).toEqual([]);
    expect(report.rules.every((rule) => rule.status === "active" || rule.status === "off")).toBe(
      true,
    );
    expect(report.rules.some((rule) => rule.status === "off")).toBe(true);
    expect(RULE_IDS.length).toBeGreaterThanOrEqual(report.rules.length);
  });

  it("doctor accurately marks v4-only rules as skipped on Tailwind v3", async () => {
    await withTempDir("tw-doctor-v3", async (dir) => {
      await mkdir(path.join(dir, "node_modules"), { recursive: true });
      await symlink(TAILWIND_V3_DIR, path.join(dir, "node_modules", "tailwindcss"), "dir");
      await writeFile(
        path.join(dir, "package.json"),
        JSON.stringify({
          name: "v3-app",
          private: true,
          devDependencies: { tailwindcss: "^3.4.0" },
        }),
        "utf8",
      );
      await writeFile(
        path.join(dir, "tailwind.config.js"),
        'module.exports = { content: ["./src/**/*.tsx"], theme: {}, plugins: [] };\n',
        "utf8",
      );

      const report = await runDoctor(dir);
      const statusOf = (id: string) => report.rules.find((r) => r.id === id)?.status;

      expect(report.designSystem.v3).toBe(true);
      expect(report.warnings).toEqual([]);
      expect(statusOf("cssConflict")).toBe("active");
      expect(statusOf("no-unknown-classes")).toBe("active");
      expect(statusOf("suggestCanonicalClasses")).toBe("skipped");
      expect(statusOf("usedBlocklistedClass")).toBe("skipped");
      expect(statusOf("shorthand-classes")).toBe("skipped");
    });
  });
});
