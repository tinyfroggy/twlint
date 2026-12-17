import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";

import { HELP } from "../src/cli.js";
import { RULE_CATALOG, RULE_IDS } from "../src/rules/catalog.js";

const root = path.resolve(import.meta.dirname, "..");
const read = (relative: string) => readFileSync(path.join(root, relative), "utf8");
const readJson = (relative: string) => JSON.parse(read(relative)) as Record<string, unknown>;

const README = read("README.md");
const SETUP = read("SETUP.md");
const SKILL = read("skills/install-twlinter/SKILL.md");
const QUICKSTART = read("docs/AGENT-QUICKSTART.md");
const ACTION = read("action.yml");

function section(markdown: string, startHeading: string, endMarker: string): string {
  const start = markdown.indexOf(startHeading);
  expect(start, `missing heading ${startHeading}`).toBeGreaterThanOrEqual(0);
  const rest = markdown.slice(start + startHeading.length);
  const end = endMarker ? rest.indexOf(endMarker) : -1;
  return end >= 0 ? rest.slice(0, end) : rest;
}

function parseTables(markdown: string): string[][][] {
  const tables: string[][][] = [];
  let current: string[][] = [];
  for (const line of markdown.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("|")) {
      if (current.length > 0) {
        tables.push(current);
        current = [];
      }
      continue;
    }
    const cells = trimmed
      .split("|")
      .slice(1, -1)
      .map((cell) => cell.trim());
    if (cells.every((cell) => /^:?-+:?$/.test(cell))) continue;
    current.push(cells);
  }
  if (current.length > 0) tables.push(current);
  return tables;
}

function customRulesTable(): Map<
  string,
  { defaultValue: string; fixable: string; description: string }
> {
  const block = section(README, "### Custom rules", "### Language-service rules");
  const [table] = parseTables(block);
  const rows = new Map<string, { defaultValue: string; fixable: string; description: string }>();
  for (const cells of (table ?? []).slice(1)) {
    expect(cells).toHaveLength(4);
    const id = cells[0]!.replace(/`/g, "");
    rows.set(id, { defaultValue: cells[1]!, fixable: cells[2]!, description: cells[3]! });
  }
  return rows;
}

function languageRulesTable(): Map<
  string,
  { capability: string; fixable: string; description: string }
> {
  const block = section(README, "### Language-service rules", "## How rules run");
  const [table] = parseTables(block);
  const rows = new Map<string, { capability: string; fixable: string; description: string }>();
  for (const cells of (table ?? []).slice(1)) {
    expect(cells).toHaveLength(4);
    const id = cells[0]!.replace(/`/g, "");
    rows.set(id, { capability: cells[1]!, fixable: cells[2]!, description: cells[3]! });
  }
  return rows;
}

describe("documentation consistency", () => {
  it("README custom and language rule tables match RULE_CATALOG exactly", () => {
    const customMeta = RULE_CATALOG.filter((rule) => rule.capability === "text");
    const languageMeta = RULE_CATALOG.filter((rule) => rule.capability !== "text");
    const customRows = customRulesTable();
    const languageRows = languageRulesTable();

    expect([...customRows.keys()].sort()).toEqual(customMeta.map((rule) => rule.id).sort());
    expect([...languageRows.keys()].sort()).toEqual(languageMeta.map((rule) => rule.id).sort());
    expect(new Set([...customRows.keys(), ...languageRows.keys()]).size).toBe(RULE_IDS.length);

    for (const rule of customMeta) {
      const row = customRows.get(rule.id)!;
      expect(row.defaultValue).toBe(`\`${rule.defaultSeverity}\``);
      expect(row.fixable).toBe(rule.fixable ? `\`${rule.fixable}\`` : "—");
      expect(row.description).toBe(rule.description);
    }
    for (const rule of languageMeta) {
      const row = languageRows.get(rule.id)!;
      expect(row.capability).toBe(`\`${rule.capability}\``);
      expect(row.fixable).toBe(rule.fixable ? `\`${rule.fixable}\`` : "—");
      expect(row.description).toBe(rule.description);
    }

    expect(README).toContain(`Custom rules (${customMeta.length}, text)`);
    const optIn = RULE_CATALOG.filter((rule) => rule.defaultSeverity === "off").map(
      (rule) => rule.id,
    );
    const optInSection = section(README, "### Custom rules", "### Language-service rules");
    for (const id of optIn) expect(optInSection).toContain(`\`${id}\``);
    expect(README).toContain("opt-in rules");
  });

  it("README compatibility table agrees with catalog capabilities and counts", () => {
    const block = section(README, "## Compatibility", "## Table of contents");
    const [table] = parseTables(block);
    const rows = new Map<string, string[]>();
    for (const cells of (table ?? []).slice(1)) {
      rows.set(cells[0]!, cells.slice(1));
    }

    const customCount = RULE_CATALOG.filter((rule) => rule.capability === "text").length;
    expect(customCount).toBe(22);
    expect(rows.get("Custom rules (22, text)")).toEqual(["✅", "✅"]);

    for (const rule of RULE_CATALOG.filter((entry) => entry.capability !== "text")) {
      const cells = rows.get(`\`${rule.id}\``);
      expect(cells, `compatibility row for ${rule.id}`).toBeDefined();
      const expectedV3 = rule.capability === "design-system-or-v3" ? "✅" : "—";
      expect(cells?.[0]).toBe(expectedV3);
      expect(cells?.[1]).toBe("✅");
    }

    const support = section(README, "### Version support", "### Where classes are found");
    expect(support).toContain(
      "`suggestCanonicalClasses`, `usedBlocklistedClass`, and `shorthand-classes`",
    );
    expect(support).toContain("require the v4 design system and are skipped on v3");
    expect(support).not.toContain(
      "`suggestCanonicalClasses`, `cssConflict`, `usedBlocklistedClass`, and\n`no-unknown-classes` run on both",
    );
  });

  it("README JSON sample parses and uses the schema v1 report keys", () => {
    const blocks = [...README.matchAll(/```json\n([\s\S]*?)\n```/g)].map((match) => match[1]!);
    const sampleText = blocks.find(
      (block) => block.includes('"diagnostics"') && block.includes('"schemaVersion"'),
    );
    expect(sampleText, "README JSON sample block").toBeDefined();
    const sample = JSON.parse(sampleText!) as Record<string, any>;

    const allowedTop = new Set([
      "schemaVersion",
      "toolVersion",
      "root",
      "status",
      "summary",
      "rules",
      "changes",
      "pendingChanges",
      "appliedFixes",
      "skippedFiles",
      "warnings",
      "errors",
      "cache",
      "explain",
      "diagnostics",
    ]);
    for (const key of Object.keys(sample))
      expect(allowedTop.has(key), `unknown key ${key}`).toBe(true);
    expect(sample.schemaVersion).toBe(1);
    expect(typeof sample.toolVersion).toBe("string");
    expect(typeof sample.root).toBe("string");
    expect(["clean", "warnings", "findings", "error", "empty"]).toContain(sample.status);
    expect(sample.summary).toMatchObject({
      matchedFiles: expect.any(Number),
      scannedFiles: expect.any(Number),
      elapsedMilliseconds: expect.any(Number),
      errorCount: expect.any(Number),
      warningCount: expect.any(Number),
    });
    expect(Array.isArray(sample.rules.ran)).toBe(true);
    expect(Array.isArray(sample.rules.skipped)).toBe(true);

    const allowedSummary = new Set([
      "matchedFiles",
      "scannedFiles",
      "elapsedMilliseconds",
      "errorCount",
      "warningCount",
      "hiddenWarningCount",
      "totalWarningCount",
      "suppressedCount",
      "baselinedCount",
      "skippedFileCount",
      "failedRuleCount",
      "pendingChangeCount",
    ]);
    for (const key of Object.keys(sample.summary)) {
      expect(allowedSummary.has(key), `unknown summary key ${key}`).toBe(true);
    }

    const allowedDiagnostic = new Set([
      "file",
      "line",
      "column",
      "endLine",
      "endColumn",
      "severity",
      "rule",
      "message",
      "source",
      "fix",
      "edits",
      "applicable",
      "suggestions",
      "data",
    ]);
    expect(Array.isArray(sample.diagnostics)).toBe(true);
    for (const diagnostic of sample.diagnostics) {
      for (const key of Object.keys(diagnostic)) {
        expect(allowedDiagnostic.has(key), `unknown diagnostic key ${key}`).toBe(true);
      }
      expect(diagnostic.line).toBeGreaterThanOrEqual(1);
      expect(diagnostic.column).toBeGreaterThanOrEqual(1);
      expect(["error", "warning"]).toContain(diagnostic.severity);
      expect(RULE_IDS).toContain(diagnostic.rule);
      expect(typeof diagnostic.applicable).toBe("boolean");
      expect(diagnostic.fix).toMatchObject({
        range: [expect.any(Number), expect.any(Number)],
        text: expect.any(String),
      });
    }

    const outputSection = section(README, "## Output", "## Continuous integration");
    for (const field of [
      "schemaVersion",
      "toolVersion",
      "root",
      "status",
      "summary",
      "rules",
      "diagnostics",
      "skippedFiles",
      "warnings",
      "errors",
      "changes",
      "pendingChanges",
      "appliedFixes",
      "cache",
      "applicable",
      "edits",
      "suppressedCount",
    ]) {
      expect(outputSection, `output docs mention ${field}`).toContain(field);
    }
    expect(outputSection).toContain("elapsedMilliseconds");
    expect(outputSection).toContain("--no-timing");
  });

  it("README doctor sample and JSON fields match current doctor output", () => {
    const sample = section(README, "$ twlinter --doctor", "The `--doctor --json`");
    const labels = [
      ...sample.matchAll(/^\s{2}([A-Za-z@][\w-]*)\s+(\S+)\s+(active|off|skipped|not-run)/gm),
    ];
    expect(labels.length).toBeGreaterThanOrEqual(4);
    for (const match of labels) {
      const [, id, capability] = match;
      const meta = RULE_CATALOG.find((rule) => rule.id === id);
      expect(meta, `doctor sample rule ${id}`).toBeDefined();
      expect(capability).toBe(meta!.capability);
    }
    expect(sample).toContain("Project");
    expect(sample).toContain("Tailwind");
    expect(sample).toContain("Design system");
    expect(sample).toContain("Files");

    const doctorSection = section(README, "The `--doctor --json`", "## Exit codes");
    for (const field of [
      "schemaVersion",
      "ok",
      "rootDir",
      "tailwind",
      "designSystem",
      "files",
      "matchedFiles",
      "theme",
      "colorValues",
      "spacingBase",
      "fontSizes",
      "rules",
      "warnings",
      "errors",
    ]) {
      expect(doctorSection, `doctor JSON docs mention ${field}`).toContain(field);
    }
  });

  it("documents the compact agent report format and its fields", () => {
    const commands = section(README, "## Commands", "## Exit codes");
    expect(commands).toContain("`agent`");
    const output = section(README, "## Output", "## Continuous integration");
    for (const field of [
      "schemaVersion",
      "toolVersion",
      "root",
      "status",
      "summary",
      "entries",
      "siteCount",
      "applicableSites",
      "rules",
      "messages",
      "errors",
      "warnings",
      "diagnostics",
      "edits",
      "applicable",
      "changes",
    ]) {
      expect(output, `agent report docs mention ${field}`).toContain(field);
    }
    for (const text of [SETUP, SKILL, QUICKSTART]) {
      expect(text).toContain("agent");
    }
  });

  it("README documents every CLI flag from HELP and the exit code matrix", () => {
    const flags = new Set(HELP.match(/--[a-z][a-z0-9-]*/g) ?? []);
    expect(flags.size).toBeGreaterThan(20);
    for (const flag of flags) {
      expect(README, `README missing ${flag}`).toContain(flag);
    }
    const exitSection = section(README, "## Exit codes", "## Configuration");
    for (const code of ["0", "1", "2"]) {
      expect(exitSection).toMatch(new RegExp(`\\|\\s*\`${code}\`\\s*\\|`));
    }
    expect(exitSection).toContain("`--quiet`");
    expect(exitSection).toContain("`--max-warnings`");
    expect(README).toContain("`twlinter [path...]`");
    expect(README).toContain("--format <fmt>");
    expect(README).toContain("--files <list>");
    for (const field of [
      "optionsSchema",
      "docsUrl",
      "hasSuggestions",
      "defaultSeverity",
      "capability",
    ]) {
      expect(README).toContain(field);
    }
  });

  it("SETUP, SKILL, and quickstart cover the agent workflow contract", () => {
    const requiredFlags = [
      "--json",
      "--fix",
      "--dry-run",
      "--root",
      "--files",
      "--stdin",
      "--changed",
      "--staged",
      "--explain",
      "--doctor",
      "--print-config",
      "--no-cache",
      "--cache-dir",
      "--no-timing",
      "--output-file",
      "--force",
      "--suppress-all",
      "--prune-baseline",
      "--report-baselined",
      "--no-baseline",
      "--baseline",
      "twlint-disable-next-line",
      "twlint-disable-line",
      "twlint-enable",
    ];
    for (const [name, text] of [
      ["SETUP.md", SETUP],
      ["SKILL.md", SKILL],
      ["AGENT-QUICKSTART.md", QUICKSTART],
    ] as const) {
      for (const flag of requiredFlags) {
        expect(text, `${name} missing ${flag}`).toContain(flag);
      }
      for (const code of ["0", "1", "2"]) {
        expect(text, `${name} missing exit code ${code}`).toContain(`\`${code}\``);
      }
    }

    for (const flag of [
      "--json",
      "--fix",
      "--dry-run",
      "--format",
      "--root",
      "--files",
      "--stdin",
      "--changed",
      "--staged",
      "--explain",
      "--doctor",
      "--print-config",
      "--no-cache",
      "--cache-dir",
      "--no-timing",
      "--workers",
      "--color",
      "--no-color",
      "--force",
      "--baseline",
      "--suppress-all",
      "--prune-baseline",
      "--report-baselined",
      "--no-baseline",
      "--output-file",
      "--daemon",
      "--mcp",
    ]) {
      expect(SETUP, `SETUP.md missing ${flag}`).toContain(flag);
    }

    expect(QUICKSTART).toMatch(/do\s*\/?\s*don'?t/i);
    expect(QUICKSTART).toContain("schemaVersion");
    expect(QUICKSTART).toContain("`status`");
    expect(QUICKSTART).toContain("diagnostics");
    expect(QUICKSTART).toContain("--fix");
    expect(QUICKSTART).toContain("--dry-run");
    expect(QUICKSTART).toContain("--files");
    expect(QUICKSTART).toContain("--stdin");
    expect(QUICKSTART).toContain("twlint-disable-next-line");
    expect(QUICKSTART).toContain("--cache");
    expect(QUICKSTART).toContain("--no-cache");
    expect(Buffer.byteLength(QUICKSTART, "utf8")).toBeLessThanOrEqual(3300);
  });

  it("published version markers and action default stay consistent", () => {
    const publishedVersion = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;
    const markerRe = /<!-- twlinter-published-version: ([^\s]+) -->/;
    const versions: string[] = [];
    for (const [name, text] of [
      ["README.md", README],
      ["SETUP.md", SETUP],
      ["SKILL.md", SKILL],
      ["AGENT-QUICKSTART.md", QUICKSTART],
    ] as const) {
      const match = text.match(markerRe);
      expect(match, `${name} published version marker`).not.toBeNull();
      const version = match![1]!;
      expect(version).toMatch(publishedVersion);
      expect(text).toContain(`Published npm release: \`${version}\``);
      expect(text.toLowerCase()).toContain("unreleased");
      versions.push(version);
    }
    expect(new Set(versions).size).toBe(1);
    const published = versions[0]!;

    const versionInput = ACTION.match(
      /inputs:[\s\S]*?\n  version:[\s\S]*?\n    default: "([^"]+)"/,
    );
    expect(versionInput, "action version default").not.toBeNull();
    const actionDefault = versionInput![1]!;
    if (actionDefault !== "latest") {
      expect(
        actionDefault,
        "exact action default must be a published version, not unpublished package version",
      ).toBe(published);
    }
    for (const text of [README, SETUP, SKILL]) {
      expect(text).toContain("npx twlinter@latest");
      expect(text).toContain(`npx twlinter@${published}`);
    }
    expect(README).toMatch(/unreleased/i);
  });

  it("twlinter.schema.json mirrors the config type and catalog", () => {
    const schema = readJson("twlinter.schema.json") as {
      type: string;
      properties: Record<string, unknown>;
      additionalProperties: boolean;
      $defs: {
        rules: {
          properties: Record<string, { description?: string; $ref?: string }>;
          additionalProperties: boolean;
        };
        booleanSetting: { type: string };
        ruleSetting: { description?: string };
        policyOptions: { properties: Record<string, unknown> };
        noRawColorsOptions: { properties: Record<string, unknown> };
      };
    };

    expect(schema.type).toBe("object");
    expect(schema.additionalProperties).toBe(false);
    expect(Object.keys(schema.properties).sort()).toEqual(
      ["$schema", "cssEntry", "extensions", "files", "ignore", "overrides", "rules"].sort(),
    );
    expect(schema.properties.cssEntry).toMatchObject({ type: "string", minLength: 1 });
    expect(schema.properties.extensions).toMatchObject({ type: "array" });
    expect(schema.$defs.booleanSetting.type).toBe("boolean");
    expect(JSON.stringify(schema.properties.rules)).toContain("#/$defs/rules");

    const ruleProperties = schema.$defs.rules.properties;
    expect(Object.keys(ruleProperties).sort()).toEqual([...RULE_IDS].sort());
    expect(schema.$defs.rules.additionalProperties).toBe(false);
    for (const rule of RULE_CATALOG) {
      const property = ruleProperties[rule.id]!;
      expect(property.description, `schema description ${rule.id}`).toBeTruthy();
      expect(
        property.description!.startsWith(rule.description),
        `schema description mismatch ${rule.id}`,
      ).toBe(true);
      expect(property.$ref).toMatch(/^#\/\$defs\//);
      const defName = property.$ref!.slice("#/$defs/".length);
      expect(schema.$defs).toHaveProperty(defName);
    }

    for (const key of ["allow", "deny", "message"]) {
      expect(schema.$defs.policyOptions.properties).toHaveProperty(key);
    }
    for (const key of [
      "allow",
      "deny",
      "message",
      "scanAllStrings",
      "mergeFunctions",
      "variantFunctions",
      "contracts",
    ]) {
      expect(schema.$defs.noRawColorsOptions.properties).toHaveProperty(key);
    }
    const overrides = schema.properties.overrides as {
      items: { required: string[]; additionalProperties: boolean };
    };
    expect(overrides.items.required).toEqual(["files"]);
    expect(overrides.items.additionalProperties).toBe(false);
  });
});
