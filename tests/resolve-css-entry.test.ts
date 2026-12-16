import { describe, it, expect } from "vitest";
import { chmod, mkdir, writeFile, rm } from "node:fs/promises";
import path from "node:path";
import os from "node:os";

import { resolveCssEntry } from "../src/discovery/resolve-css-entry.js";

async function withTempDir(fn: () => Promise<void>) {
  const dir = path.join(os.tmpdir(), `tw-test-css-${Math.random().toString(36).slice(2)}`);
  await mkdir(dir, { recursive: true });
  const originalCwd = process.cwd();
  process.chdir(dir);
  try {
    await fn();
  } finally {
    process.chdir(originalCwd);
    await rm(dir, { recursive: true, force: true });
  }
}

async function createFile(relPath: string, content: string) {
  const filePath = path.resolve(relPath);
  await mkdir(path.dirname(filePath), { recursive: true });
  await writeFile(filePath, content, "utf8");
}

describe("resolveCssEntry", () => {
  it("auto-discovers CSS file with @import tailwindcss (double quotes)", async () => {
    await withTempDir(async () => {
      await createFile("src/app.css", '@import "tailwindcss";');
      const result = await resolveCssEntry();
      expect(result).toContain(path.join("src", "app.css"));
    });
  });

  it("auto-discovers CSS file with @import tailwindcss (single quotes)", async () => {
    await withTempDir(async () => {
      await createFile("styles/global.css", "@import 'tailwindcss';");
      const result = await resolveCssEntry();
      expect(result).toContain(path.join("styles", "global.css"));
    });
  });

  it("throws when no tailwindcss import found", async () => {
    await withTempDir(async () => {
      await createFile("src/app.css", "body { color: red; }");
      await expect(resolveCssEntry()).rejects.toThrow(
        "Could not find a Tailwind v4 CSS entry file",
      );
    });
  });

  it("throws when multiple CSS entries exist and none is preferred", async () => {
    await withTempDir(async () => {
      await createFile("a.css", '@import "tailwindcss";');
      await createFile("b.css", '@import "tailwindcss";');
      await expect(resolveCssEntry()).rejects.toThrow("Multiple Tailwind v4 CSS entry files found");
    });
  });

  it("picks preferred entry when multiple exist", async () => {
    await withTempDir(async () => {
      await createFile("src/app.css", '@import "tailwindcss";');
      await createFile("other.css", '@import "tailwindcss";');
      const result = await resolveCssEntry();
      expect(result).toContain(path.join("src", "app.css"));
    });
  });

  it("prefers the shallowest candidate over nested fixture duplicates", async () => {
    await withTempDir(async () => {
      await createFile("app/src/app.css", '@import "tailwindcss";');
      await createFile("tests/fixtures/app/src/app.css", '@import "tailwindcss";');
      const result = await resolveCssEntry();
      expect(result).toBe(path.resolve("app/src/app.css"));
    });
  });

  it("rejects same-rank ambiguous entries and lists their paths", async () => {
    await withTempDir(async () => {
      await createFile("packages/a/src/app.css", '@import "tailwindcss";');
      await createFile("packages/b/src/app.css", '@import "tailwindcss";');
      await expect(resolveCssEntry()).rejects.toThrow(
        /Multiple Tailwind v4 CSS entry files found[\s\S]*packages\/a\/src\/app\.css[\s\S]*packages\/b\/src\/app\.css/,
      );
    });
  });

  it("prefers exact preferred relative paths over other entries", async () => {
    await withTempDir(async () => {
      await createFile("src/app.css", '@import "tailwindcss";');
      await createFile("tests/fixtures/ambiguous/src/app.css", '@import "tailwindcss";');
      const result = await resolveCssEntry();
      expect(result).toBe(path.resolve("src/app.css"));
    });
  });

  it("accepts an explicit cssEntry override", async () => {
    await withTempDir(async () => {
      await createFile("packages/a/src/app.css", '@import "tailwindcss";');
      await createFile("packages/b/src/app.css", '@import "tailwindcss";');
      const direct = await resolveCssEntry(process.cwd(), "packages/b/src/app.css");
      expect(direct).toBe(path.resolve("packages/b/src/app.css"));
      const viaObject = await resolveCssEntry(process.cwd(), {
        cssEntry: "packages/b/src/app.css",
      });
      expect(viaObject).toBe(path.resolve("packages/b/src/app.css"));
      await expect(resolveCssEntry(process.cwd(), "packages/missing/src/app.css")).rejects.toThrow(
        "Cannot read Tailwind CSS entry",
      );
    });
  });

  it("resolves transitive local imports to the outer entry file", async () => {
    await withTempDir(async () => {
      await createFile(
        "src/index.css",
        ['@import "./tailwind.css";', "@theme { --color-brand: #123456; }"].join("\n"),
      );
      await createFile(
        "src/tailwind.css",
        '@import "tailwindcss";\n@utility tab-4 { tab-size: 4; }',
      );
      const result = await resolveCssEntry();
      expect(result).toBe(path.resolve("src/index.css"));
    });
  });

  it("skips unreadable CSS candidates with a warning and continues", async () => {
    await withTempDir(async () => {
      await createFile("src/app.css", '@import "tailwindcss";');
      await createFile("src/extra.css", '@import "tailwindcss";');
      await chmod(path.resolve("src/extra.css"), 0o000);
      try {
        const warnings: string[] = [];
        const result = await resolveCssEntry(process.cwd(), { warnings });
        expect(result).toBe(path.resolve("src/app.css"));
        expect(warnings).toHaveLength(1);
        expect(warnings[0]).toContain("extra.css");
      } finally {
        await chmod(path.resolve("src/extra.css"), 0o644).catch(() => {});
      }
    });
  });

  it("works with an explicit rootDir independent of cwd", async () => {
    const dir = path.join(os.tmpdir(), `tw-test-css-root-${Math.random().toString(36).slice(2)}`);
    await mkdir(path.join(dir, "src"), { recursive: true });
    await writeFile(path.join(dir, "src/app.css"), '@import "tailwindcss";', "utf8");
    try {
      const result = await resolveCssEntry(dir);
      expect(result).toBe(path.join(dir, "src/app.css"));
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
