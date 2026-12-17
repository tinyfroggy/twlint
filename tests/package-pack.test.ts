import { describe, it, expect } from "vitest";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

const root = path.resolve(import.meta.dirname, "..");
const pkg = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8")) as {
  name: string;
  version: string;
  bin: Record<string, string>;
  exports: Record<string, { types?: string; default?: string } | string>;
  files: string[];
  scripts: Record<string, string>;
};

describe("package manifest and packed CLI", () => {
  it("declares the plugin, lint, and package exports plus packable files", () => {
    expect(pkg.name).toBe("twlinter");
    expect(pkg.bin.twlinter).toBe("dist/cli.js");
    expect(pkg.exports["."]).toMatchObject({ default: "./dist/plugin.js" });
    expect(pkg.exports["./plugin"]).toMatchObject({ default: "./dist/plugin.js" });
    expect(pkg.exports["./lint"]).toMatchObject({
      types: "./dist/lint.d.ts",
      default: "./dist/lint.js",
    });
    expect(pkg.exports["./package.json"]).toBe("./package.json");
    for (const entry of [
      "dist",
      "twlinter.schema.json",
      "README.md",
      "SETUP.md",
      "docs",
      "skills",
    ]) {
      expect(pkg.files).toContain(entry);
    }
    expect(pkg.scripts.prepare).toContain("npm run build");
    expect(pkg.scripts.prepare).toMatch(/husky\s*\|\|\s*true/);
    expect(pkg.scripts.prepack).toContain("npm run build");
    expect(pkg.scripts.prepack).toContain("npm run clean");
    expect(pkg.scripts["verify:package"]).toBe("node scripts/verify-package.mjs");
    expect(pkg.scripts.release).toContain("verify-release.mjs");
  });

  it("packs the expected files and exposes a working .bin/twlinter without network", () => {
    if (!existsSync(path.join(root, "dist", "cli.js"))) {
      // The verifier runs the build itself when dist is absent.
      expect(existsSync(path.join(root, "scripts", "verify-package.mjs"))).toBe(true);
    }
    const result = spawnSync(process.execPath, ["scripts/verify-package.mjs"], {
      cwd: root,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 120_000,
    });
    expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
    expect(result.stdout).toContain("package smoke OK");
    expect(result.stdout).toContain(".bin/twlinter works");
  }, 120_000);
});
