import { afterAll, describe, expect, it } from "vitest";
import { mkdir, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { resolveProjectInputFiles } from "../src/discovery/resolve-inputs.js";

const tempDirs: string[] = [];

async function createTempDir(): Promise<string> {
  const dir = path.join(os.tmpdir(), `tw-test-symlink-${Math.random().toString(36).slice(2)}`);
  await mkdir(dir, { recursive: true });
  tempDirs.push(dir);
  return dir;
}

async function createFile(dir: string, relativePath: string, content = "") {
  const filePath = path.join(dir, relativePath);
  await mkdir(path.dirname(filePath), { recursive: true });
  await writeFile(filePath, content, "utf8");
}

afterAll(async () => {
  await Promise.all(tempDirs.map((dir) => rm(dir, { recursive: true, force: true })));
});

describe("symlink discovery", () => {
  it("skips symlink files and directories by default (safe behavior)", async () => {
    const dir = await createTempDir();
    await createFile(dir, "src/app.tsx", "");
    await createFile(dir, "src/nested/tool.tsx", "");
    await symlink(path.join(dir, "src", "app.tsx"), path.join(dir, "link-file.tsx"));
    await symlink(path.join(dir, "src"), path.join(dir, "link-dir"));
    await symlink(dir, path.join(dir, "src", "loop"));
    await symlink(dir, path.join(dir, "src", "self"));
    await symlink(path.join(dir, "missing.tsx"), path.join(dir, "broken.tsx"));

    const files = await resolveProjectInputFiles(["**/*.tsx"], undefined, { rootDir: dir });
    const relative = files.map((file) => path.relative(dir, file).split(path.sep).join("/"));
    expect(relative).toEqual(["src/app.tsx", "src/nested/tool.tsx"]);
  });

  it("follows symlinks when enabled and prevents directory cycles", async () => {
    const dir = await createTempDir();
    await createFile(dir, "src/app.tsx", "");
    await createFile(dir, "src/nested/tool.tsx", "");
    await symlink(path.join(dir, "src", "app.tsx"), path.join(dir, "link-file.tsx"));
    await symlink(path.join(dir, "src"), path.join(dir, "link-dir"));
    await symlink(dir, path.join(dir, "src", "loop"));
    await symlink(dir, path.join(dir, "src", "self"));
    await symlink(path.join(dir, "missing.tsx"), path.join(dir, "broken.tsx"));

    const files = await resolveProjectInputFiles(["**/*.tsx"], undefined, {
      rootDir: dir,
      followSymlinks: true,
    });
    const relative = files.map((file) => path.relative(dir, file).split(path.sep).join("/"));
    expect(relative).toContain("src/app.tsx");
    expect(relative).toContain("src/nested/tool.tsx");
    expect(relative).toContain("link-file.tsx");
    // The directory alias to an already-visited real directory is skipped,
    // and self-referential/cyclic symlinks never loop.
    expect(relative).not.toContain("link-dir/app.tsx");
    expect(relative).not.toContain("broken.tsx");
    expect(relative.length).toBeLessThan(20);
  }, 5000);

  it("follows symlinks to directories outside the project root with cycle protection", async () => {
    const dir = await createTempDir();
    const external = await createTempDir();
    await createFile(dir, "src/app.tsx", "");
    await createFile(external, "shared/widget.tsx", "");
    await symlink(external, path.join(dir, "external-link"));
    await symlink(dir, path.join(external, "back-loop"));

    const files = await resolveProjectInputFiles(["**/*.tsx"], undefined, {
      rootDir: dir,
      followSymlinks: true,
    });
    const relative = files.map((file) => path.relative(dir, file).split(path.sep).join("/"));
    expect(relative).toContain("external-link/shared/widget.tsx");
    expect(relative).toContain("src/app.tsx");
  }, 5000);
});
