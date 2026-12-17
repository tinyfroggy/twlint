#!/usr/bin/env node
/**
 * Release consistency checks.
 *
 * Usage:
 *   node scripts/verify-release.mjs pre
 *     Validate the git tag, package.json version, action default, and that the
 *     release-status markers in the docs agree before publishing.
 *   node scripts/verify-release.mjs post
 *     Verify npm dist-tags and the published CLI match package.json, and that
 *     the docs/action metadata match the released version.
 *   node scripts/verify-release.mjs update-docs
 *     Rewrite the published-release status note in README/SETUP/SKILL to the
 *     current package version (run after publishing, before committing docs).
 */
import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const mode = process.argv[2] ?? "pre";
const DOC_FILES = [
  "README.md",
  "SETUP.md",
  "skills/install-twlinter/SKILL.md",
  "docs/AGENT-QUICKSTART.md",
];
const PUBLISHED_RE = /<!-- twlinter-published-version: ([0-9]+\.[0-9]+\.[0-9]+[^ ]*) -->/g;

function fail(message) {
  console.error(`release check failed: ${message}`);
  process.exit(1);
}

function readJson(file) {
  return JSON.parse(readFileSync(file, "utf8"));
}

function packageInfo() {
  const pkg = readJson(path.join(root, "package.json"));
  return { name: pkg.name, version: pkg.version };
}

function actionDefaultVersion() {
  const text = readFileSync(path.join(root, "action.yml"), "utf8");
  const match = text.match(
    /inputs:\n(?:[\s\S]*?\n)?  version:\n(?:[ \t]+.*\n)*?[ \t]+default:\s*["']?([^"'\n]+)["']?/,
  );
  if (!match) fail("could not find inputs.version.default in action.yml");
  return match?.[1]?.trim() ?? "";
}

function docPublishedVersions() {
  const versions = [];
  for (const file of DOC_FILES) {
    const text = readFileSync(path.join(root, file), "utf8");
    const matches = [...text.matchAll(PUBLISHED_RE)];
    if (matches.length === 0) {
      fail(`${file} is missing the twlinter-published-version marker`);
      continue;
    }
    for (const match of matches) versions.push({ file, version: match[1] });
  }
  return versions;
}

function checkAction(version) {
  const actionVersion = actionDefaultVersion();
  if (actionVersion !== "latest" && actionVersion !== version) {
    fail(
      `action.yml version default "${actionVersion}" is neither "latest" nor the package version ${version}`,
    );
  }
  return actionVersion;
}

function checkDocs(version, { allowStale = false } = {}) {
  const versions = docPublishedVersions();
  const unique = new Set(versions.map((entry) => entry.version));
  if (unique.size > 1) {
    fail(
      `docs disagree on the published version: ${versions.map((entry) => `${entry.file}=${entry.version}`).join(", ")}`,
    );
  }
  const published = versions[0]?.version;
  if (!allowStale && published !== version) {
    fail(
      `docs describe published version ${published}, but package.json is ${version}; run "node scripts/verify-release.mjs update-docs" after publishing`,
    );
  }
  return published;
}

function run(command, args, options = {}) {
  const result = spawnSync(command, args, {
    cwd: root,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    env: process.env,
  });
  return {
    ok: result.status === 0,
    stdout: (result.stdout ?? "").trim(),
    stderr: (result.stderr ?? "").trim(),
    status: result.status,
  };
}

function npmView(spec) {
  const npm = process.platform === "win32" ? "npm.cmd" : "npm";
  return parseNpmViewVersion(run(npm, ["view", spec, "version", "--json"]).stdout);
}

/**
 * `npm view <spec> version --json` prints `"1.2.3"` on older npm and
 * `["1.2.3"]` on npm 12+. Return the last version either way.
 */
function parseNpmViewVersion(stdout) {
  if (!stdout) return "";
  try {
    const parsed = JSON.parse(stdout);
    const value = Array.isArray(parsed) ? parsed.at(-1) : parsed;
    return typeof value === "string" ? value : "";
  } catch {
    return stdout.trim().replace(/^"|"$/g, "");
  }
}

function waitForPublished(version) {
  const attempts = Number(process.env.TWLINTER_RELEASE_WAIT_ATTEMPTS ?? 15);
  const delayMs = Number(process.env.TWLINTER_RELEASE_WAIT_MS ?? 2000);
  for (let attempt = 1; attempt <= attempts; attempt++) {
    const latest = npmView("twlinter@latest");
    if (latest === version) return true;
    if (attempt < attempts) {
      const wait = spawnSync(process.execPath, ["-e", `setTimeout(() => {}, ${delayMs})`]);
      void wait;
    }
  }
  return false;
}

function updateDocs(version) {
  for (const file of DOC_FILES) {
    const filePath = path.join(root, file);
    const text = readFileSync(filePath, "utf8");
    const markerCheck = /<!-- twlinter-published-version: [^\s]+ -->/;
    if (!markerCheck.test(text)) {
      fail(`${file} is missing the twlinter-published-version marker`);
      continue;
    }
    const updated = text
      .replace(PUBLISHED_RE, `<!-- twlinter-published-version: ${version} -->`)
      .replace(
        /Published npm release:\s*`?[0-9]+\.[0-9]+\.[0-9]+(?:-[^\s`]+)?`?/g,
        `Published npm release: \`${version}\``,
      )
      .replace(
        /currently resolves to [0-9]+\.[0-9]+\.[0-9]+(?:-[^\s;,]+)?/g,
        `currently resolves to ${version}`,
      )
      .replace(/npx twlinter@[0-9]+\.[0-9]+\.[0-9]+(?:-[^\s`]+)?/g, `npx twlinter@${version}`)
      .replace(/`[0-9]+\.[0-9]+\.[0-9]+(?:-[^\s`]+)?` today/g, `\`${version}\` today`);
    if (updated !== text) writeFileSync(filePath, updated, "utf8");
  }
}

function verifyPre() {
  const { version } = packageInfo();
  const tag = process.env.GITHUB_REF_NAME;
  if (tag && /^v/.test(tag) && tag !== `v${version}`) {
    fail(`git tag ${tag} does not match package.json version v${version}`);
  }
  const actionVersion = checkAction(version);
  const published = checkDocs(version, { allowStale: true });
  console.log(
    `release preflight OK: package ${version}, tag ${tag ?? "(none)"}, action default ${actionVersion}, docs published ${published}`,
  );
}

function verifyPost() {
  const { name, version } = packageInfo();
  const actionVersion = checkAction(version);
  const latest = npmView(`${name}@latest`);
  if (latest !== version) {
    fail(`npm latest is ${latest || "(missing)"}, expected ${version}`);
    return;
  }
  const exact = npmView(`${name}@${version}`);
  if (exact !== version) {
    fail(`npm ${name}@${version} resolved to ${exact || "(missing)"}`);
    return;
  }
  // Some registries take a moment to serve the new tarball to npx.
  let npxVersion = "";
  for (let attempt = 0; attempt < 5; attempt++) {
    const npx = run("npx", ["--yes", `${name}@${version}`, "--version"]);
    if (npx.ok) {
      npxVersion = npx.stdout.trim();
      if (npxVersion === version) break;
    }
  }
  if (npxVersion !== version) {
    fail(`npx ${name}@${version} --version returned "${npxVersion}", expected ${version}`);
    return;
  }
  const publishedRules = run("npx", ["--yes", `${name}@${version}`, "--rules", "--format", "json"]);
  if (!publishedRules.ok) {
    fail(`published CLI --rules --format json failed: ${publishedRules.stderr}`);
    return;
  }
  const publishedPayload = JSON.parse(publishedRules.stdout);
  const local = run(process.execPath, [
    path.join(root, "dist", "cli.js"),
    "--rules",
    "--format",
    "json",
  ]);
  if (!local.ok) {
    fail(`local CLI --rules --format json failed: ${local.stderr}`);
    return;
  }
  const localPayload = JSON.parse(local.stdout);
  const publishedIds = (publishedPayload.rules ?? []).map((rule) => rule.id).sort();
  const localIds = (localPayload.rules ?? []).map((rule) => rule.id).sort();
  if (JSON.stringify(publishedIds) !== JSON.stringify(localIds)) {
    fail(
      `published rule set differs from this checkout (published ${publishedIds.length}, local ${localIds.length})`,
    );
    return;
  }

  const latestAgain = waitForPublished(version) ? npmView(`${name}@latest`) : latest;
  if (latestAgain !== version) {
    fail(`npm dist-tag latest is ${latestAgain || "(missing)"}, expected ${version}`);
    return;
  }
  const published = checkDocs(version, { allowStale: true });
  if (published !== version) {
    fail(
      `docs still record published version ${published}; run "node scripts/verify-release.mjs update-docs" and commit`,
    );
    return;
  }
  console.log(
    `release postflight OK: ${name}@${version} is latest, published CLI and ${publishedIds.length} rules match, action default ${actionVersion}`,
  );
}

if (mode === "pre") {
  verifyPre();
} else if (mode === "post") {
  verifyPost();
} else if (mode === "update-docs") {
  const { version } = packageInfo();
  updateDocs(version);
  console.log(`updated published-version docs to ${version}`);
} else {
  fail(`unknown mode "${mode}" (use pre, post, or update-docs)`);
}
