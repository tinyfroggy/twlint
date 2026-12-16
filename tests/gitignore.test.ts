import { describe, it, expect } from "vitest";
import { mkdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { loadGitignore } from "../src/discovery/gitignore.js";
import { resolveProjectInputFiles } from "../src/discovery/resolve-inputs.js";

async function withTempDir(fn: (dir: string) => Promise<void>) {
  const dir = path.join(os.tmpdir(), `tw-gitignore-${Math.random().toString(36).slice(2)}`);
  await mkdir(dir, { recursive: true });
  const originalCwd = process.cwd();
  process.chdir(dir);
  try {
    await fn(dir);
  } finally {
    process.chdir(originalCwd);
    await rm(dir, { recursive: true, force: true });
  }
}

async function createFile(dir: string, relPath: string, content = "") {
  const filePath = path.join(dir, relPath);
  await mkdir(path.dirname(filePath), { recursive: true });
  await writeFile(filePath, content, "utf8");
}

describe("loadGitignore", () => {
  it("matches root directories, anchored paths, and globs", async () => {
    await withTempDir(async (dir) => {
      await createFile(
        dir,
        ".gitignore",
        ["# comments", "", "output/", "/generated", "*.log", "!keep.log", "docs/**/draft*"].join(
          "\n",
        ),
      );

      const ignored = await loadGitignore(dir);
      expect(ignored).not.toBeNull();
      expect(ignored!("output", true)).toBe(true);
      expect(ignored!("output", false)).toBe(false);
      expect(ignored!("src/output", true)).toBe(true);
      expect(ignored!("generated", true)).toBe(true);
      expect(ignored!("src/generated", true)).toBe(false);
      expect(ignored!("app.log", false)).toBe(true);
      expect(ignored!("keep.log", false)).toBe(false);
      expect(ignored!("docs/draft.html", false)).toBe(true);
      expect(ignored!("docs/a/b/draft.html", false)).toBe(true);
      expect(ignored!("src/App.tsx", false)).toBe(false);
    });
  });

  it("returns null when there is no .gitignore", async () => {
    await withTempDir(async (dir) => {
      expect(await loadGitignore(dir)).toBeNull();
    });
  });
});

describe("resolveProjectInputFiles with .gitignore", () => {
  it("skips gitignored directories such as output/", async () => {
    await withTempDir(async (dir) => {
      await createFile(dir, ".gitignore", "output/\n");
      await createFile(dir, "src/app.tsx", "");
      await createFile(dir, "output/plan.html", "");
      await createFile(dir, "nested/output/page.html", "");

      const files = await resolveProjectInputFiles();
      const relative = files.map((file) => path.relative(dir, file).split(path.sep).join("/"));

      expect(relative).toContain("src/app.tsx");
      expect(relative.some((file) => file.startsWith("output/"))).toBe(false);
      expect(relative.some((file) => file.includes("nested/output/"))).toBe(false);
    });
  });

  it("skips ignored files matched by explicit patterns", async () => {
    await withTempDir(async (dir) => {
      await createFile(dir, ".gitignore", "generated/\n");
      await createFile(dir, "src/app.tsx", "");
      await createFile(dir, "generated/report.html", "");

      const files = await resolveProjectInputFiles(["**/*.{tsx,html}"]);
      expect(files.some((file) => file.includes("generated"))).toBe(false);
    });
  });
});
