#!/usr/bin/env node
/**
 * Packaging smoke checks.
 *
 * Verifies the npm manifest, `npm pack` file list, package exports, and that
 * a packed tarball exposes a working `.bin/twlinter` entry point. No network
 * access is required: the tarball is extracted into a temporary directory and
 * resolved against the workspace node_modules.
 */
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const args = new Set(process.argv.slice(2));
const skipBuild = args.has("--skip-build");

function fail(message) {
  throw new Error(message);
}

function run(command, commandArgs, options = {}) {
  const result = spawnSync(command, commandArgs, {
    cwd: options.cwd ?? root,
    encoding: "utf8",
    stdio: options.stdio ?? ["ignore", "pipe", "pipe"],
    env: process.env,
  });
  if (result.status !== 0) {
    const detail = [result.stdout, result.stderr].filter(Boolean).join("\n").trim();
    fail(
      `${command} ${commandArgs.join(" ")} failed (exit ${result.status ?? "signal"}): ${detail || result.error?.message || "no output"}`,
    );
  }
  return result;
}

function readJson(file) {
  return JSON.parse(readFileSync(file, "utf8"));
}

/** npm versions differ on whether `pack --json` returns an array or an object keyed by name. */
function packResults(parsed) {
  if (Array.isArray(parsed)) return parsed;
  if (parsed && typeof parsed === "object") return Object.values(parsed);
  return [];
}

function checkManifest(pkg) {
  if (pkg.engines?.node !== ">=20") fail(`expected engines.node ">=20", got ${pkg.engines?.node}`);
  if (pkg.bin?.twlinter !== "dist/cli.js") fail("bin.twlinter must point at dist/cli.js");

  for (const key of [".", "./plugin", "./lint", "./package.json"]) {
    if (!pkg.exports?.[key]) fail(`missing package export ${key}`);
  }
  for (const key of ["dist", "twlinter.schema.json", "README.md", "SETUP.md", "docs", "skills"]) {
    if (!Array.isArray(pkg.files) || !pkg.files.includes(key)) {
      fail(`package.json files must include ${key}`);
    }
  }

  const prepare = String(pkg.scripts?.prepare ?? "");
  if (!/npm run build/.test(prepare)) fail("prepare script must build dist for git installs");
  if (!/husky\s*\|\|\s*true/.test(prepare)) fail("prepare script must tolerate missing husky");
  if (!/npm run clean && npm run build/.test(String(pkg.scripts?.prepack ?? ""))) {
    fail("prepack must rebuild a clean dist");
  }
}

function maybeBuild() {
  if (skipBuild) return;
  if (existsSync(path.join(root, "dist", "cli.js"))) return;
  const npm = process.platform === "win32" ? "npm.cmd" : "npm";
  run(npm, ["run", "build"], { stdio: "inherit" });
}

function checkDryRunPack() {
  const npm = process.platform === "win32" ? "npm.cmd" : "npm";
  const result = run(npm, ["pack", "--dry-run", "--json", "--ignore-scripts"], { cwd: root });
  let parsed;
  try {
    parsed = JSON.parse(result.stdout);
  } catch {
    fail(`npm pack --dry-run did not return JSON:\n${result.stdout}\n${result.stderr}`);
  }
  const results = packResults(parsed);
  const files = new Set((results[0]?.files ?? []).map((entry) => entry.path));
  const required = [
    "package.json",
    "dist/cli.js",
    "dist/lint.js",
    "dist/plugin.js",
    "twlinter.schema.json",
    "README.md",
    "SETUP.md",
    "docs/AGENT-QUICKSTART.md",
    "skills/install-twlinter/SKILL.md",
    "action.yml",
    "scripts/action-run.mjs",
    "LICENSE",
  ];
  for (const file of required) {
    if (!files.has(file)) fail(`packed package is missing ${file}`);
  }
  for (const file of files) {
    if (file.startsWith("src/") || file.startsWith("tests/")) {
      fail(`packed package unexpectedly includes ${file}`);
    }
  }
  return files.size;
}

function checkPackedInstall(pkg) {
  const npm = process.platform === "win32" ? "npm.cmd" : "npm";
  const tempDir = mkdtempSync(path.join(root, ".pack-smoke-"));
  try {
    const packDir = path.join(tempDir, "pack");
    mkdirSync(packDir, { recursive: true });
    const result = run(npm, ["pack", "--ignore-scripts", "--pack-destination", packDir, "--json"], {
      cwd: root,
    });
    const parsed = JSON.parse(result.stdout);
    const tarballName = packResults(parsed)[0]?.filename;
    if (!tarballName) fail("npm pack did not report a tarball filename");
    const tarball = path.join(packDir, tarballName);

    const extractDir = path.join(tempDir, "extract");
    mkdirSync(extractDir, { recursive: true });
    run("tar", ["-xzf", tarball, "-C", extractDir]);
    const packageDir = path.join(extractDir, "package");
    if (!existsSync(path.join(packageDir, "dist", "cli.js"))) {
      fail("packed dist/cli.js is missing");
    }
    const cliPath = path.join(packageDir, "dist", "cli.js");
    const source = readFileSync(cliPath, "utf8");
    if (!source.startsWith("#!/usr/bin/env node")) {
      fail("packed dist/cli.js must keep its node shebang");
    }
    if (process.platform !== "win32") {
      const mode = statSync(cliPath).mode;
      if ((mode & 0o111) === 0) fail("packed dist/cli.js is not executable");
    }

    // Simulate npm's .bin link layout without needing registry access.
    const projectDir = path.join(tempDir, "project");
    const nodeModules = path.join(projectDir, "node_modules");
    const binDir = path.join(nodeModules, ".bin");
    mkdirSync(binDir, { recursive: true });
    if (process.platform === "win32") {
      // On Windows execute the target through node; npm would create a .cmd shim.
      const version = run(process.execPath, [cliPath, "--version"], { cwd: projectDir });
      if (version.stdout.trim() !== pkg.version) {
        fail(`packed CLI reported version ${version.stdout.trim()}, expected ${pkg.version}`);
      }
      return;
    }
    symlinkSync(packageDir, path.join(nodeModules, "twlinter"), "dir");
    const binPath = path.join(binDir, "twlinter");
    symlinkSync(path.join("..", "twlinter", "dist", "cli.js"), binPath, "file");

    const version = run(binPath, ["--version"], { cwd: projectDir });
    if (version.stdout.trim() !== pkg.version) {
      fail(
        `packed .bin/twlinter reported version ${version.stdout.trim()}, expected ${pkg.version}`,
      );
    }
    const help = run(binPath, ["--help"], { cwd: projectDir });
    for (const flag of ["--json", "--format", "--root", "--fix", "--baseline"]) {
      if (!help.stdout.includes(flag)) fail(`packed CLI --help is missing ${flag}`);
    }
    const rules = run(binPath, ["--rules", "--format", "json"], { cwd: projectDir });
    const payload = JSON.parse(rules.stdout);
    if (!Array.isArray(payload.rules) || payload.rules.length === 0) {
      fail("packed CLI --rules --format json returned no rules");
    }
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
}

function main() {
  const pkg = readJson(path.join(root, "package.json"));
  checkManifest(pkg);
  maybeBuild();
  for (const target of ["dist/cli.js", "dist/lint.js", "dist/plugin.js"]) {
    if (!existsSync(path.join(root, target))) fail(`missing build output ${target}`);
  }
  const dryRunFileCount = checkDryRunPack();
  checkPackedInstall(pkg);
  console.log(
    `package smoke OK: ${pkg.name}@${pkg.version}, ${dryRunFileCount} packed files, .bin/twlinter works`,
  );
}

try {
  main();
} catch (error) {
  console.error(`package smoke failed: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
}
