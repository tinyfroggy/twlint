import { afterAll, describe, expect, it } from "vitest";
import { mkdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { resolveTailwindProject } from "../src/discovery/resolve-tailwind-project.js";

const V4_FIXTURE = path.resolve(import.meta.dirname, "fixtures", "tw-v4-app");

const tempDirs: string[] = [];

async function createTempDir(): Promise<string> {
  const dir = path.join(os.tmpdir(), `tw-test-resolve-${Math.random().toString(36).slice(2)}`);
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

describe("resolveTailwindProject", () => {
  it("detects a v4 project and resolves its CSS entry", async () => {
    const project = await resolveTailwindProject(V4_FIXTURE);
    expect(project.version).toBe(4);
    if (project.version !== 4) throw new Error("expected v4 project");
    expect(project.cssEntry.endsWith(path.join("src", "app.css"))).toBe(true);
  });

  it("rejects unsupported Tailwind versions", async () => {
    const dir = await createTempDir();
    await createFile(
      dir,
      "node_modules/tailwindcss/package.json",
      JSON.stringify({ name: "tailwindcss", version: "2.2.19", main: "index.js" }),
    );
    await createFile(dir, "node_modules/tailwindcss/index.js", "module.exports = {};");

    await expect(resolveTailwindProject(dir)).rejects.toThrow(
      "Unsupported Tailwind CSS version: 2.2.19",
    );
  });

  it("explains that a config needs Tailwind installed", async () => {
    const dir = await createTempDir();
    await createFile(dir, "package.json", JSON.stringify({ name: "fixture", private: true }));
    await createFile(dir, "tailwind.config.js", "module.exports = {};");

    await expect(resolveTailwindProject(dir)).rejects.toThrow(
      "Found a Tailwind CSS config but `tailwindcss` is not installed",
    );
  });

  it("rejects Tailwind v5 and newer instead of treating them as v4", async () => {
    const dir = await createTempDir();
    await createFile(dir, "package.json", JSON.stringify({ name: "fixture", private: true }));
    await createFile(
      dir,
      "node_modules/tailwindcss/package.json",
      JSON.stringify({ name: "tailwindcss", version: "5.0.0" }),
    );
    await createFile(dir, "src/app.css", '@import "tailwindcss";');

    await expect(resolveTailwindProject(dir)).rejects.toThrow(
      "Unsupported Tailwind CSS version: 5.0.0",
    );
  });

  it("reports a malformed package.json instead of claiming Tailwind is not installed", async () => {
    const dir = await createTempDir();
    await createFile(dir, "package.json", "{ bad json !!!");
    await createFile(dir, "tailwind.config.js", "module.exports = {};");
    await createFile(
      dir,
      "node_modules/tailwindcss/package.json",
      JSON.stringify({ name: "tailwindcss", version: "3.4.19" }),
    );

    await expect(resolveTailwindProject(dir)).rejects.toThrow(/Cannot parse .*package\.json/);
    await expect(resolveTailwindProject(dir)).rejects.not.toThrow("not installed");
  });

  it("reports a malformed package.json for v4 projects too", async () => {
    const dir = await createTempDir();
    await createFile(dir, "package.json", "{ bad json !!!");
    await createFile(dir, "src/app.css", '@import "tailwindcss";');

    await expect(resolveTailwindProject(dir)).rejects.toThrow(/Cannot parse .*package\.json/);
  });

  it("accepts an explicit cssEntry override for v4 projects", async () => {
    const dir = await createTempDir();
    await createFile(dir, "package.json", JSON.stringify({ name: "fixture", private: true }));
    await createFile(
      dir,
      "node_modules/tailwindcss/package.json",
      JSON.stringify({ name: "tailwindcss", version: "4.0.0" }),
    );
    await createFile(dir, "src/app.css", '@import "tailwindcss";');
    await createFile(dir, "src/other.css", '@import "tailwindcss";');

    const project = await resolveTailwindProject(dir, { cssEntry: "src/other.css" });
    expect(project.version).toBe(4);
    if (project.version !== 4) throw new Error("expected v4 project");
    expect(project.cssEntry).toBe(path.join(dir, "src", "other.css"));
  });
});
