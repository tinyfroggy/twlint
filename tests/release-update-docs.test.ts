import { describe, it, expect } from "vitest";
import { spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const root = path.resolve(import.meta.dirname, "..");
const DOCS = [
  "README.md",
  "SETUP.md",
  "skills/install-twlinter/SKILL.md",
  "docs/AGENT-QUICKSTART.md",
];

describe("verify-release update-docs", () => {
  it("rewrites every published-version reference the docs contract checks", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "twlinter-release-docs-"));
    try {
      for (const file of [...DOCS, "package.json", "action.yml", "scripts/verify-release.mjs"]) {
        cpSync(path.join(root, file), path.join(dir, file), { recursive: true });
      }
      const pkgPath = path.join(dir, "package.json");
      const pkg = JSON.parse(readFileSync(pkgPath, "utf8")) as { version: string };
      pkg.version = "99.1.0";
      writeFileSync(pkgPath, JSON.stringify(pkg, null, 2));

      const result = spawnSync(
        process.execPath,
        [path.join(dir, "scripts/verify-release.mjs"), "update-docs"],
        { encoding: "utf8" },
      );
      expect(result.status, result.stderr).toBe(0);

      for (const file of DOCS) {
        const text = readFileSync(path.join(dir, file), "utf8");
        expect(text, file).toContain("<!-- twlinter-published-version: 99.1.0 -->");
        expect(text, file).toContain("Published npm release: `99.1.0`");
        expect(text, file).not.toMatch(/currently resolves to (?!99\.1\.0)\d/);
        expect(text, file).not.toMatch(/npx twlinter@(?!99\.1\.0)\d/);
      }
      for (const file of ["README.md", "SETUP.md", "skills/install-twlinter/SKILL.md"]) {
        expect(readFileSync(path.join(dir, file), "utf8"), file).toContain("npx twlinter@99.1.0");
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
