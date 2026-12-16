import { afterEach, describe, expect, it } from "vitest";
import { existsSync } from "node:fs";
import path from "node:path";

import { lintProject } from "../src/core/lint-project.js";
import { RULE_IDS } from "../src/rules/catalog.js";
import {
  createTempTracker,
  createV3Project,
  createV4Project,
  parseJson,
  runCli,
  writeProjectFile,
} from "./helpers/verification.js";

const tracker = createTempTracker();

afterEach(() => {
  tracker.cleanup();
});

describe("F-111 worker ran/skipped rule ordering", () => {
  it("returns catalog-ordered ran/skipped rule ids from a multi-worker v3 scan", () => {
    const dir = createV3Project(tracker);
    for (let index = 0; index < 5; index++) {
      writeProjectFile(
        dir,
        `src/f${index}.tsx`,
        `const A${index} = <div className="p-4 p-4 flex-col block" />;\n`,
      );
    }
    const args = ["--json", "--root", dir, "--no-cache", "--workers", "2"];
    const snapshots: Array<{ ran: string[]; skipped: string[] }> = [];
    for (let run = 0; run < 2; run++) {
      const result = runCli(args);
      expect(result.status).toBe(1);
      const payload = parseJson<{
        rules: {
          ran: string[];
          skipped: Array<{ id: string; reason: string }>;
        };
      }>(result.stdout);
      const ranSet = new Set(payload.rules.ran);
      expect(payload.rules.ran).toEqual(RULE_IDS.filter((id) => ranSet.has(id)));
      expect(payload.rules.skipped.length).toBeGreaterThan(0);
      const skippedIds = payload.rules.skipped.map((rule) => rule.id);
      const indexOf = new Map(RULE_IDS.map((id, index) => [id, index]));
      const indexes = skippedIds.map((id) => indexOf.get(id) ?? 9999);
      expect(indexes).toEqual([...indexes].sort((a, b) => a - b));
      expect(skippedIds).toEqual(
        expect.arrayContaining([
          "suggestCanonicalClasses",
          "usedBlocklistedClass",
          "shorthand-classes",
        ]),
      );
      expect(skippedIds.every((id) => RULE_IDS.includes(id))).toBe(true);
      snapshots.push({ ran: payload.rules.ran, skipped: skippedIds });
    }
    expect(snapshots[1]).toEqual(snapshots[0]);
  }, 45_000);
});

describe("F-098 deterministic code-point ordering under locales", () => {
  it("keeps diagnostics and JSON byte-identical across LC_ALL locales", () => {
    const dir = createV4Project(tracker);
    for (const name of ["B.tsx", "a.tsx", "_.tsx", "z.tsx"]) {
      writeProjectFile(dir, name, 'const A = <div className="p-4 p-4" />;\n');
    }
    const args = ["--no-timing", "--json", "--root", dir, "--no-cache", "--workers", "1"];
    const first = runCli(args, {
      env: { LC_ALL: "tr_TR.UTF-8", LANG: "tr_TR.UTF-8" },
    });
    const second = runCli(args, { env: { LC_ALL: "C", LANG: "C" } });
    expect(first.status).toBe(1);
    expect(second.status).toBe(1);
    expect(first.stdout).toBe(second.stdout);
    const payload = parseJson<{ diagnostics: Array<{ file: string }> }>(first.stdout);
    const fileOrder = [...new Set(payload.diagnostics.map((diagnostic) => diagnostic.file))];
    expect(fileOrder).toEqual(["B.tsx", "_.tsx", "a.tsx", "z.tsx"]);
  }, 30_000);
});

describe("F-038 Tailwind @plugin loading and graceful degradation", () => {
  it("loads a valid local @plugin module", async () => {
    const dir = createV4Project(tracker, '@import "tailwindcss";\n@plugin "./fake-plugin.cjs";\n');
    writeProjectFile(
      dir,
      "fake-plugin.cjs",
      [
        'const fs = require("node:fs");',
        'const path = require("node:path");',
        'fs.writeFileSync(path.join(__dirname, "plugin-loaded.txt"), "yes", "utf8");',
        "module.exports = function fakePlugin() {};",
        "",
      ].join("\n"),
    );
    writeProjectFile(dir, "a.tsx", 'const A = <div className="p-4 p-4" />;\n');
    const result = await lintProject({
      rootDir: dir,
      noConfig: true,
      cache: false,
      workers: 1,
    });
    expect(existsSync(path.join(dir, "plugin-loaded.txt"))).toBe(true);
    expect(result.warnings?.join("\n") ?? "").not.toContain("Could not load Tailwind plugin");
    expect(
      result.diagnostics.some((diagnostic) => diagnostic.rule === "no-duplicate-utilities"),
    ).toBe(true);
  }, 30_000);

  it("degrades with a warning and valid JSON when @plugin cannot be resolved", () => {
    const dir = createV4Project(
      tracker,
      '@import "tailwindcss";\n@plugin "./missing-plugin.cjs";\n',
    );
    writeProjectFile(dir, "a.tsx", 'const A = <div className="p-4 p-4" />;\n');
    const result = runCli(["--json", "--root", dir, "--no-config", "--no-cache", "--workers", "1"]);
    expect(result.status).toBe(1);
    const payload = parseJson<{
      status: string;
      warnings?: string[];
      diagnostics: Array<{ rule: string }>;
    }>(result.stdout);
    expect(payload.status).toBe("warnings");
    expect(
      payload.warnings?.some(
        (warning) =>
          warning.includes("Could not load Tailwind plugin") &&
          warning.includes("missing-plugin.cjs"),
      ),
    ).toBe(true);
    expect(
      payload.diagnostics.some((diagnostic) => diagnostic.rule === "no-duplicate-utilities"),
    ).toBe(true);
  }, 30_000);
});

describe("F-061 suppression diagnostics in JSON", () => {
  it("warns about unknown suppression rule ids and reports suppressedCount", () => {
    const dir = createV4Project(tracker);
    writeProjectFile(
      dir,
      "a.tsx",
      [
        "// twlint-disable-next-line typo-rule",
        'const A = <div className="text-red-500" />;',
        "// twlint-disable-next-line no-raw-colors",
        'const B = <div className="text-red-500" />;',
        'const C = <div className="text-red-500" />;',
        "",
      ].join("\n"),
    );
    const result = runCli(["--json", "--root", dir, "--no-config", "--no-cache", "--workers", "1"]);
    expect(result.status).toBe(1);
    const payload = parseJson<{
      summary: { suppressedCount?: number; warningCount: number };
      warnings?: string[];
      diagnostics: Array<{ file: string; rule: string; line: number }>;
    }>(result.stdout);
    expect(payload.summary.suppressedCount).toBe(1);
    expect(payload.warnings?.join("\n")).toContain('Unknown rule "typo-rule"');
    expect(payload.warnings?.join("\n")).toContain("a.tsx:1");
    const rawColors = payload.diagnostics.filter(
      (diagnostic) => diagnostic.rule === "no-raw-colors",
    );
    expect(rawColors).toHaveLength(2);
    expect(rawColors.map((diagnostic) => diagnostic.line)).toEqual([2, 5]);
  }, 30_000);
});
