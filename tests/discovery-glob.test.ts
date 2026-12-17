import { describe, expect, it } from "vitest";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { performance } from "node:perf_hooks";
import os from "node:os";
import path from "node:path";

import {
  clearGlobRegExpCache,
  findFiles,
  getGlobCacheStats,
  globToRegExp,
  matchesFilePattern,
  resetGlobCacheStats,
} from "../src/discovery/glob.js";

async function withTempDir(fn: (dir: string) => Promise<void>) {
  const dir = path.join(os.tmpdir(), `tw-test-glob-${Math.random().toString(36).slice(2)}`);
  await mkdir(dir, { recursive: true });
  try {
    await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function createFile(dir: string, relPath: string, content = "") {
  const filePath = path.join(dir, relPath);
  await mkdir(path.dirname(filePath), { recursive: true });
  await writeFile(filePath, content, "utf8");
}

describe("globToRegExp", () => {
  it("matches recursive extensions", () => {
    const re = globToRegExp("**/*.css");
    expect(re.test("src/app.css")).toBe(true);
    expect(re.test("app.css")).toBe(true);
    expect(re.test("src/app.tsx")).toBe(false);
  });

  it("expands brace alternatives via findFiles matching", async () => {
    await withTempDir(async (dir) => {
      await createFile(dir, "src/app.tsx", "");
      await createFile(dir, "src/app.css", "");
      await createFile(dir, "src/notes.txt", "");
      const files = await findFiles(["**/*.{tsx,css}"], { cwd: dir });
      expect(files.some((f) => f.endsWith("app.tsx"))).toBe(true);
      expect(files.some((f) => f.endsWith("app.css"))).toBe(true);
      expect(files.some((f) => f.endsWith("notes.txt"))).toBe(false);
    });
  });
});

describe("glob syntax correctness", () => {
  it("supports nested brace alternatives", () => {
    expect(matchesFilePattern("a", "{a,{b,c}}")).toBe(true);
    expect(matchesFilePattern("b", "{a,{b,c}}")).toBe(true);
    expect(matchesFilePattern("c", "{a,{b,c}}")).toBe(true);
    expect(matchesFilePattern("d", "{a,{b,c}}")).toBe(false);
    expect(matchesFilePattern("src/app/page.tsx", "src/{app,{lib,test}}/*.{tsx,ts}")).toBe(true);
    expect(matchesFilePattern("src/lib/page.ts", "src/{app,{lib,test}}/*.{tsx,ts}")).toBe(true);
    expect(matchesFilePattern("src/other/page.ts", "src/{app,{lib,test}}/*.{tsx,ts}")).toBe(false);
  });

  it("treats escaped braces and magic characters literally", () => {
    expect(matchesFilePattern("a{b,c}", "a\\{b,c\\}")).toBe(true);
    expect(matchesFilePattern("a*b", "a\\*b")).toBe(true);
    expect(matchesFilePattern("axb", "a\\*b")).toBe(false);
    expect(matchesFilePattern("a?b", "a\\?b")).toBe(true);
    expect(matchesFilePattern("a[q]b", "a\\[q\\]b")).toBe(true);
    expect(matchesFilePattern("a\\b.ts", "a\\\\b.ts")).toBe(true);
  });

  it("normalizes an optional leading ./", () => {
    expect(matchesFilePattern("src/a.ts", "./src/**")).toBe(true);
    expect(matchesFilePattern("src/a.ts", "././src/**/*.ts")).toBe(true);
    expect(matchesFilePattern("src/a.tsx", "./src/**/*.ts")).toBe(false);
  });

  it("handles negated character classes and malformed ranges defensively", () => {
    expect(matchesFilePattern("a", "[!a]")).toBe(false);
    expect(matchesFilePattern("b", "[!a]")).toBe(true);
    expect(matchesFilePattern("/", "[!a]")).toBe(false);
    expect(matchesFilePattern("a", "[^a]")).toBe(false);
    expect(matchesFilePattern("b", "[^a]")).toBe(true);
    expect(matchesFilePattern("d", "[!a-c]")).toBe(true);
    expect(matchesFilePattern("b", "[!a-c]")).toBe(false);

    // Descending ranges are valid glob input from user configs; never throw.
    expect(() => globToRegExp("[z-a]")).not.toThrow();
    expect(() => matchesFilePattern("z", "[z-a]")).not.toThrow();
    expect(matchesFilePattern("z", "[z-a]")).toBe(true);
    expect(matchesFilePattern("-", "[z-a]")).toBe(true);
    expect(matchesFilePattern("a", "[z-a]")).toBe(true);
    expect(matchesFilePattern("b", "[z-a]")).toBe(false);
    expect(matchesFilePattern("-", "[a\\-z]")).toBe(true);
    expect(matchesFilePattern("b", "[a\\-z]")).toBe(false);
    expect(matchesFilePattern("[abc", "[abc")).toBe(true);
    expect(matchesFilePattern("a", "[abc")).toBe(false);
    expect(matchesFilePattern("[abc", "\\[abc")).toBe(true);
  });

  it("matches globstar segments without matching the directory itself", () => {
    expect(matchesFilePattern("src", "src/**")).toBe(false);
    expect(matchesFilePattern("src/a.ts", "src/**")).toBe(true);
    expect(matchesFilePattern("src/a/b.ts", "src/**/*.ts")).toBe(true);
    expect(matchesFilePattern("a/b.ts", "**/a/**/b.ts")).toBe(true);
    expect(matchesFilePattern("x/a/y/z/b.ts", "**/a/**/b.ts")).toBe(true);
    expect(matchesFilePattern("a.js", "**/*.{js,ts}")).toBe(true);
  });

  it("never throws for arbitrary glob-like input", () => {
    const patterns = [
      "",
      "/",
      "[",
      "]",
      "[!",
      "[]",
      "[!]",
      "[z-a]",
      "[a-",
      "{-}",
      "{}",
      "{a,",
      "\\",
      "a//b",
      "***",
      "**/*.{",
    ];
    for (const pattern of patterns) {
      expect(() => globToRegExp(pattern)).not.toThrow();
      expect(() => matchesFilePattern("a/b", pattern)).not.toThrow();
    }
  });

  it("compiles repeated brace groups without exponential blowup", () => {
    const pattern = `${"{a,b}".repeat(16)}.ts`;
    const path = `${"a".repeat(16)}.ts`;
    const started = performance.now();
    expect(matchesFilePattern(path, pattern)).toBe(true);
    expect(matchesFilePattern(`${"a".repeat(15)}z.ts`, pattern)).toBe(false);
    expect(performance.now() - started).toBeLessThan(300);
  });

  it("caps pathological brace patterns without throwing or expanding exponentially", () => {
    const hugePattern = `${"{a,b}".repeat(600)}.ts`;
    const started = performance.now();
    expect(() => globToRegExp(hugePattern)).not.toThrow();
    expect(() => matchesFilePattern("a.ts", hugePattern)).not.toThrow();
    expect(performance.now() - started).toBeLessThan(300);
  });

  it("avoids exponential backtracking on repeated globstars and stars", () => {
    const repeatedGlobstars = `${"**/".repeat(8)}nomatch`;
    const repeatedGlobstars100 = `${Array(100).fill("**").join("/")}/file.tsx`;
    const repeatedStars = `${"**".repeat(8)}x`;

    const started = performance.now();
    expect(globToRegExp(repeatedGlobstars).test(`${"a/".repeat(25)}x`)).toBe(false);
    expect(globToRegExp(repeatedGlobstars).test(`${"a/".repeat(25)}nomatch`)).toBe(true);
    expect(globToRegExp(repeatedGlobstars100).test("a/b/c/file.tsx")).toBe(true);
    expect(globToRegExp(repeatedStars).test(`${"a".repeat(500)}y`)).toBe(false);
    expect(globToRegExp(repeatedStars).test(`${"a".repeat(500)}x`)).toBe(true);
    expect(performance.now() - started).toBeLessThan(150);
  });

  it("caches compiled RegExp objects per pattern", () => {
    clearGlobRegExpCache();
    resetGlobCacheStats();
    const pattern = "cache-test/**/*.tsx";
    const first = globToRegExp(pattern);
    const second = globToRegExp(pattern);
    expect(first).toBe(second);
    expect(getGlobCacheStats().compiles).toBe(1);
    expect(getGlobCacheStats().hits).toBe(1);

    const before = getGlobCacheStats().compiles;
    for (let i = 0; i < 100; i++) {
      expect(matchesFilePattern("cache-test/src/a.tsx", pattern)).toBe(true);
      expect(matchesFilePattern("other/a.ts", "cache-test/**/*.ts")).toBe(false);
    }
    expect(getGlobCacheStats().compiles).toBe(before + 1);
  });
});

describe("findFiles", () => {
  it("finds nested files and skips ignored segments", async () => {
    await withTempDir(async (dir) => {
      await createFile(dir, "src/app.tsx", "");
      await createFile(dir, "node_modules/pkg/index.tsx", "");
      await createFile(dir, ".next/server/app.tsx", "");
      const files = await findFiles(["**/*.tsx"], {
        cwd: dir,
        ignore: ["**/node_modules/**", "**/.next/**"],
      });
      expect(files.some((f) => f.endsWith("src/app.tsx"))).toBe(true);
      expect(files.some((f) => f.includes("node_modules"))).toBe(false);
      expect(files.some((f) => f.includes(".next"))).toBe(false);
    });
  });

  it("resolves exact file names without a walk", async () => {
    await withTempDir(async (dir) => {
      await createFile(dir, "tailwind.config.js", "module.exports = {};");
      const files = await findFiles(["tailwind.config.js", "tailwind.config.ts"], {
        cwd: dir,
      });
      expect(files).toHaveLength(1);
      expect(files[0].endsWith("tailwind.config.js")).toBe(true);
    });
  });

  it("skips dotfiles when dot is false", async () => {
    await withTempDir(async (dir) => {
      await createFile(dir, ".hidden/app.tsx", "");
      await createFile(dir, "src/app.tsx", "");
      const files = await findFiles(["**/*.tsx"], { cwd: dir, dot: false });
      expect(files.some((f) => f.endsWith("src/app.tsx"))).toBe(true);
      expect(files.some((f) => f.includes(".hidden"))).toBe(false);
    });
  });
});
