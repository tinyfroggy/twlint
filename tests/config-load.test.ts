import { afterAll, describe, expect, it } from "vitest";
import { mkdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { loadConfig } from "../src/rules/load-config.js";

const tempDirs: string[] = [];

async function createTempDir(): Promise<string> {
  const dir = path.join(os.tmpdir(), `tw-test-config-${Math.random().toString(36).slice(2)}`);
  await mkdir(dir, { recursive: true });
  tempDirs.push(dir);
  return dir;
}

async function createFile(rootDir: string, relativePath: string, content: string) {
  const filePath = path.join(rootDir, relativePath);
  await mkdir(path.dirname(filePath), { recursive: true });
  await writeFile(filePath, content, "utf8");
}

afterAll(async () => {
  await Promise.all(tempDirs.map((dir) => rm(dir, { recursive: true, force: true })));
});

describe("loadConfig", () => {
  it("loads a JSON config file relative to rootDir", async () => {
    const dir = await createTempDir();
    await createFile(
      dir,
      "twlinter.config.json",
      JSON.stringify({ rules: { "no-raw-colors": "off" } }),
    );
    const loaded = loadConfig(dir);
    expect(loaded.path).toBe(path.join(dir, "twlinter.config.json"));
    expect(loaded.config?.rules?.["no-raw-colors"]).toBe("off");
    expect(loaded.warnings).toEqual([]);
  });

  it("loads package.json#twlinter when it is an object", async () => {
    const dir = await createTempDir();
    await createFile(
      dir,
      "package.json",
      JSON.stringify({ name: "fixture", twlinter: { rules: { "no-raw-colors": "error" } } }),
    );
    const loaded = loadConfig(dir);
    expect(loaded.path).toBe(path.join(dir, "package.json"));
    expect(loaded.config?.rules?.["no-raw-colors"]).toBe("error");
    expect(loaded.warnings).toEqual([]);
  });

  it("warns and ignores an invalid package.json#twlinter type", async () => {
    const dir = await createTempDir();
    await createFile(dir, "package.json", JSON.stringify({ name: "fixture", twlinter: "nope" }));
    const loaded = loadConfig(dir);
    expect(loaded.config).toBeNull();
    expect(loaded.path).toBeNull();
    expect(loaded.warnings).toHaveLength(1);
    expect(loaded.warnings[0]).toContain("package.json#twlinter");
  });

  it("reports malformed package.json with its path instead of silently ignoring it", async () => {
    const dir = await createTempDir();
    await createFile(dir, "package.json", "{ bad json !!!");
    expect(() => loadConfig(dir)).toThrow(/could not parse .*package\.json/);
  });

  it("reports malformed explicit config JSON with its path", async () => {
    const dir = await createTempDir();
    await createFile(dir, "custom.json", "{ nope");
    expect(() => loadConfig(dir, "custom.json")).toThrow(/could not parse .*custom\.json/);
  });
});
