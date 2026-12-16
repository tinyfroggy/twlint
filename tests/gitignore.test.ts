import { describe, it, expect } from "vitest";
import { mkdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { loadGitignore, parseGitignoreLayer } from "../src/discovery/gitignore.js";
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

  it("follows git escaping for wildcards, spaces, and leading #/!", async () => {
    await withTempDir(async (dir) => {
      await createFile(
        dir,
        ".gitignore",
        ["\\*.log", "foo\\ bar.txt", "\\#note.md", "\\!keep.log", "trail\\ ", "*.tmp"].join("\n"),
      );

      const ignored = await loadGitignore(dir);
      expect(ignored).not.toBeNull();
      expect(ignored!("foo.log", false)).toBe(false);
      expect(ignored!("*.log", false)).toBe(true);
      expect(ignored!("foo bar.txt", false)).toBe(true);
      expect(ignored!("foo", false)).toBe(false);
      expect(ignored!("#note.md", false)).toBe(true);
      expect(ignored!("note.md", false)).toBe(false);
      expect(ignored!("!keep.log", false)).toBe(true);
      expect(ignored!("keep.log", false)).toBe(false);
      expect(ignored!("trail ", false)).toBe(true);
      expect(ignored!("trail", false)).toBe(false);
      expect(ignored!("file.tmp", false)).toBe(true);
    });
  });

  it("ignores unescaped trailing spaces but preserves escaped internal spaces", async () => {
    await withTempDir(async (dir) => {
      await createFile(dir, ".gitignore", "foo   \nbar\\ \n");
      const ignored = await loadGitignore(dir);
      expect(ignored).not.toBeNull();
      expect(ignored!("foo", false)).toBe(true);
      expect(ignored!("bar ", false)).toBe(true);
      expect(ignored!("bar", false)).toBe(false);
    });
  });

  it("handles escaped literal filenames across special characters", async () => {
    await withTempDir(async (dir) => {
      const names = ["*.log", "?.txt", "[abc].ts", "#note.md", "!keep.md", "foo bar.txt", "trail "];
      for (const filename of names) {
        const escaped = filename.replace(/[\\*?[\]!# ]/g, "\\$&");
        const layer = parseGitignoreLayer(escaped, dir);
        expect(layer, escaped).not.toBeNull();
        expect(layer!.evaluate(filename, false), escaped).toBe(true);
        expect(layer!.evaluate("unrelated.txt", false), escaped).not.toBe(true);
      }
    });
  });

  it("does not throw on malformed character classes", async () => {
    await withTempDir(async (dir) => {
      await createFile(dir, ".gitignore", "[z-a]\n");
      const ignored = await loadGitignore(dir);
      expect(ignored).not.toBeNull();
      expect(() => ignored!("b", false)).not.toThrow();
      expect(ignored!("z", false)).toBe(true);
      expect(ignored!("b", false)).toBe(false);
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

describe("nested .gitignore support", () => {
  it("applies nested ignore files relative to their directory", async () => {
    await withTempDir(async (dir) => {
      await createFile(dir, ".gitignore", "*.tmp\nignored/\n*.log\n");
      await createFile(
        dir,
        "src/.gitignore",
        "*.gen.ts\n!keep.gen.ts\n/local-only.ts\n!important.log\n",
      );
      await createFile(dir, "src/generated/.gitignore", "sub/*.skip\n");
      await createFile(dir, "src/app.tsx", "");
      await createFile(dir, "src/drop.tmp", "");
      await createFile(dir, "src/ignored/x.tsx", "");
      await createFile(dir, "src/drop.gen.ts", "");
      await createFile(dir, "src/keep.gen.ts", "");
      await createFile(dir, "src/local-only.ts", "");
      await createFile(dir, "src/nested/local-only.ts", "");
      await createFile(dir, "src/nested/important.log", "");
      await createFile(dir, "src/generated/foo.tsx", "");
      await createFile(dir, "src/generated/sub/x.skip", "");

      const files = await resolveProjectInputFiles(["**/*"], undefined, { rootDir: dir });
      const relative = files.map((file) => path.relative(dir, file).split(path.sep).join("/"));

      expect(relative).toContain("src/app.tsx");
      expect(relative).toContain("src/keep.gen.ts");
      expect(relative).toContain("src/nested/local-only.ts");
      expect(relative).toContain("src/generated/foo.tsx");
      expect(relative).toContain("src/nested/important.log");
      expect(relative).not.toContain("src/drop.tmp");
      expect(relative).not.toContain("src/ignored/x.tsx");
      expect(relative).not.toContain("src/drop.gen.ts");
      expect(relative).not.toContain("src/local-only.ts");
      expect(relative).not.toContain("src/generated/sub/x.skip");
    });
  });

  it("does not re-include files inside an ignored directory", async () => {
    await withTempDir(async (dir) => {
      await createFile(dir, ".gitignore", "output/\n");
      await createFile(dir, "output/.gitignore", "!plan.html\n");
      await createFile(dir, "src/app.tsx", "");
      await createFile(dir, "output/plan.html", "");

      const files = await resolveProjectInputFiles(["**/*"], undefined, {
        rootDir: dir,
      });
      expect(files.some((file) => file.includes("output"))).toBe(false);
      expect(files.some((file) => file.endsWith("app.tsx"))).toBe(true);
    });
  });

  it("applies nested ignore rules to exact file patterns", async () => {
    await withTempDir(async (dir) => {
      await createFile(dir, "src/.gitignore", "generated/\n*.skip.ts\n");
      await createFile(dir, "src/app.tsx", "");
      await createFile(dir, "src/generated/page.tsx", "");
      await createFile(dir, "src/drop.skip.ts", "");

      const files = await resolveProjectInputFiles(
        ["src/generated/page.tsx", "src/drop.skip.ts", "src/app.tsx"],
        undefined,
        { rootDir: dir },
      );
      const relative = files.map((file) => path.relative(dir, file).split(path.sep).join("/"));
      expect(relative).toEqual(["src/app.tsx"]);
    });
  });
});
