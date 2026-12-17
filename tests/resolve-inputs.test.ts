import { describe, it, expect } from "vitest";
import { resolveProjectInputFiles } from "../src/discovery/resolve-inputs.js";
import { mkdir, writeFile, rm } from "node:fs/promises";
import path from "node:path";
import os from "node:os";

async function withTempDir(fn: (dir: string) => Promise<void>) {
  const dir = path.join(os.tmpdir(), `tw-test-${Math.random().toString(36).slice(2)}`);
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

async function createFile(dir: string, relPath: string, content: string) {
  const filePath = path.join(dir, relPath);
  await mkdir(path.dirname(filePath), { recursive: true });
  await writeFile(filePath, content, "utf8");
}

describe("resolveProjectInputFiles", () => {
  it("uses default patterns when no patterns provided", async () => {
    await withTempDir(async (dir) => {
      await createFile(
        dir,
        "src/app.tsx",
        'export default function App() { return <div className="flex" /> }',
      );
      const files = await resolveProjectInputFiles();
      expect(files.length).toBeGreaterThanOrEqual(1);
      expect(files.some((f) => f.endsWith("app.tsx"))).toBe(true);
    });
  });

  it("hard-filters dependency and build directories", async () => {
    await withTempDir(async (dir) => {
      await createFile(dir, "src/app.tsx", "");
      await createFile(dir, "node_modules/pkg/index.tsx", "");
      await createFile(dir, ".next/server/app.tsx", "");
      const files = await resolveProjectInputFiles();
      expect(files.some((f) => f.endsWith("src/app.tsx"))).toBe(true);
      expect(files.some((f) => f.includes("node_modules"))).toBe(false);
      expect(files.some((f) => f.includes(".next"))).toBe(false);
    });
  });

  it("ignores generated output from popular React frameworks", async () => {
    await withTempDir(async (dir) => {
      await createFile(dir, "app/routes/index.tsx", "");
      await createFile(dir, ".tanstack/start/server/index.tsx", "");
      await createFile(dir, ".vinxi/build/client/index.tsx", "");
      await createFile(dir, ".output/public/index.html", "");
      await createFile(dir, ".vercel/output/static/index.html", "");
      await createFile(dir, ".netlify/edge-functions/index.tsx", "");
      await createFile(dir, "public/build/manifest.tsx", "");
      await createFile(dir, "storybook-static/index.html", "");

      const files = await resolveProjectInputFiles();

      expect(files.some((f) => f.endsWith("app/routes/index.tsx"))).toBe(true);
      expect(files.some((f) => f.includes(".tanstack"))).toBe(false);
      expect(files.some((f) => f.includes(".vinxi"))).toBe(false);
      expect(files.some((f) => f.includes(".output"))).toBe(false);
      expect(files.some((f) => f.includes(".vercel"))).toBe(false);
      expect(files.some((f) => f.includes(".netlify"))).toBe(false);
      expect(files.some((f) => f.includes(`${path.sep}public${path.sep}build${path.sep}`))).toBe(
        false,
      );
      expect(files.some((f) => f.includes("storybook-static"))).toBe(false);
    });
  });

  it("resolves against an explicit rootDir independent of cwd", async () => {
    const dir = path.join(os.tmpdir(), `tw-test-root-${Math.random().toString(36).slice(2)}`);
    await mkdir(path.join(dir, "src"), { recursive: true });
    await writeFile(path.join(dir, "src", "app.tsx"), "", "utf8");
    try {
      const files = await resolveProjectInputFiles(undefined, undefined, { rootDir: dir });
      expect(files).toEqual([path.join(dir, "src", "app.tsx")]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("builds patterns from configured extensions when files are omitted", async () => {
    await withTempDir(async (dir) => {
      await createFile(dir, "src/view.php", '<div class="p-4"></div>');
      await createFile(dir, "src/doc.md", '<div class="grid"></div>');
      await createFile(dir, "src/app.tsx", '<div className="flex" />');

      const files = await resolveProjectInputFiles(undefined, undefined, {
        rootDir: dir,
        extensions: ["php", ".md"],
      });
      const relative = files.map((file) => path.relative(dir, file).split(path.sep).join("/"));
      expect(relative).toEqual(["src/doc.md", "src/view.php"]);
    });
  });

  it("reports invalid files/ignore types and falls back instead of scanning zero files", async () => {
    await withTempDir(async (dir) => {
      await createFile(dir, "src/app.tsx", '<div className="flex" />');
      const warnings: string[] = [];
      const files = await resolveProjectInputFiles("src/**" as never, {} as never, {
        rootDir: dir,
        warnings,
      });
      expect(files.map((file) => path.relative(dir, file).split(path.sep).join("/"))).toEqual([
        "src/app.tsx",
      ]);
      expect(warnings).toHaveLength(2);
      expect(warnings.join("\n")).toContain('"files"');
      expect(warnings.join("\n")).toContain('"ignore"');
    });
  });
});
