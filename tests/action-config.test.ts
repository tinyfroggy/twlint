import { describe, it, expect } from "vitest";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

// @ts-expect-error - the action runner is a plain ESM script without a .d.ts.
import { parseActionArgs } from "../scripts/action-run.mjs";

const root = path.resolve(import.meta.dirname, "..");
const action = readFileSync(path.join(root, "action.yml"), "utf8");
const runner = readFileSync(path.join(root, "scripts", "action-run.mjs"), "utf8");

function inputBlock(name: string): string {
  const start = action.indexOf(`\n  ${name}:`);
  expect(start, `missing input ${name}`).toBeGreaterThanOrEqual(0);
  const rest = action.slice(start + 1);
  const next = rest.slice(1).search(/\n  [a-z][a-z-]+:/);
  return next >= 0 ? rest.slice(0, next + 1) : rest;
}

function outputBlock(name: string): string {
  const start = action.indexOf(`\n  ${name}:`);
  expect(start, `missing output ${name}`).toBeGreaterThanOrEqual(0);
  const rest = action.slice(start + 1);
  const next = rest.slice(1).search(/\n  [a-z][a-z-]+:/);
  return next >= 0 ? rest.slice(0, next + 1) : rest;
}

describe("GitHub action metadata", () => {
  it("declares required inputs and a published or latest version default", () => {
    expect(action).toContain("name: twlinter");
    expect(action).toContain("runs:\n  using: composite");
    const version = inputBlock("version");
    const match = version.match(/default:\s*"([^"]+)"/);
    expect(match, "version default").not.toBeNull();
    const defaultValue = match![1]!;
    if (defaultValue !== "latest") {
      // An exact default must not point at an unpublished version.
      const marker = readFileSync(path.join(root, "README.md"), "utf8").match(
        /<!-- twlinter-published-version: ([^\s]+) -->/,
      );
      expect(defaultValue).toBe(marker?.[1]);
      expect(defaultValue).not.toBe("0.9.0");
    }
    expect(inputBlock("args")).toContain("default:");
    expect(inputBlock("working-directory")).toContain('default: "."');
    expect(inputBlock("node-version")).toContain('default: "20"');
  });

  it("sets up Node with a pinned action and runs the Node runner", () => {
    expect(action).toMatch(/uses: actions\/setup-node@[0-9a-f]{40} # v\d+/);
    expect(action).toContain("node-version: ${{ inputs.node-version }}");
    expect(action).toContain('node "$GITHUB_ACTION_PATH/scripts/action-run.mjs"');
    expect(existsSync(path.join(root, "scripts", "action-run.mjs"))).toBe(true);
    expect(action).not.toMatch(/secrets\./i);
    expect(action).not.toMatch(/NODE_AUTH_TOKEN|NPM_TOKEN/);
  });

  it("declares outputs that the runner writes", () => {
    const outputs = [
      "exit-code",
      "status",
      "error-count",
      "warning-count",
      "diagnostic-count",
      "output-file",
    ];
    for (const name of outputs) {
      const block = outputBlock(name);
      expect(block).toContain(`steps.twlinter.outputs.${name}`);
      expect(runner).toMatch(new RegExp(`["']?${name}["']?\\s*:`));
    }
    expect(action).toContain("id: twlinter");
    expect(runner).toContain("GITHUB_STEP_SUMMARY");
    expect(runner).toContain("GITHUB_OUTPUT");
  });
});

describe("parseActionArgs", () => {
  it("keeps quoted arguments with spaces intact", () => {
    expect(parseActionArgs('--config "my config.json" --format github')).toEqual([
      "--config",
      "my config.json",
      "--format",
      "github",
    ]);
    expect(parseActionArgs("--files 'src/a b.tsx' --json")).toEqual([
      "--files",
      "src/a b.tsx",
      "--json",
    ]);
  });

  it("handles empty arguments, escapes, and JSON arrays", () => {
    expect(parseActionArgs('--config "" --json')).toEqual(["--config", "", "--json"]);
    expect(parseActionArgs('--files "src/a\\"b.tsx"')).toEqual(["--files", 'src/a"b.tsx']);
    expect(parseActionArgs('["--config", "my config.json", "--format", "agent"]')).toEqual([
      "--config",
      "my config.json",
      "--format",
      "agent",
    ]);
  });

  it("accepts one argument per line and ignores blank lines", () => {
    expect(parseActionArgs("--config\nmy config.json\n\n--format\nagent\n")).toEqual([
      "--config",
      "my config.json",
      "--format",
      "agent",
    ]);
  });

  it("rejects malformed JSON, non-string JSON arrays, and unterminated quotes", () => {
    expect(() => parseActionArgs("[--json]")).toThrow(/could not be parsed/);
    expect(() => parseActionArgs('["--json", 1]')).toThrow(/array of strings/);
    expect(() => parseActionArgs('{"args":[]}')).not.toThrow();
    expect(() => parseActionArgs('--config "my config.json')).toThrow(/unterminated/);
  });

  it("is safe for the action's default empty input", () => {
    expect(parseActionArgs("")).toEqual([]);
    expect(parseActionArgs("   \n  ")).toEqual([]);
    expect(parseActionArgs(undefined)).toEqual([]);
  });
});

describe("release version policy", () => {
  it("never defaults the action to an exact unpublished package version", () => {
    const value = inputBlock("version").match(/default:\s*"([^"]+)"/)?.[1];
    expect(value).toBe("latest");
  });
});
