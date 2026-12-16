import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";

import { matchesFilePattern } from "../discovery/glob.js";

import type { Diagnostic, FailedRule, SkippedRule } from "../types.js";

/**
 * The design-system rules need an async Tailwind compile, but ESLint/Oxlint
 * rules are synchronous. The plugin delegates those rules to the twlinter CLI
 * in the same project root, respecting project config, then answers each rule
 * from a cache keyed by file mtime/size and config fingerprint. Changed files
 * are refreshed with a single-file CLI run rather than a whole-project scan.
 *
 * Set `TWLINTER_DELEGATE=0` to disable delegation (context rules then report
 * nothing in the plugin and are only available via the CLI).
 */

const CONTEXT_RULE_IDS = new Set([
  "suggestCanonicalClasses",
  "cssConflict",
  "usedBlocklistedClass",
  "shorthand-classes",
  "no-unknown-classes",
]);

const CONFIG_FILES = [
  "package.json",
  "twlinter.config.json",
  ".twlintrc.json",
  ".twlintrc",
  "twlinter.json",
];

type FileCacheEntry = {
  mtimeMs: number;
  size: number;
  byRule: Map<string, Diagnostic[]>;
};

type DelegateCache = {
  rootDir: string;
  fingerprint: string;
  files: Map<string, FileCacheEntry>;
  failedRules: Map<string, string>;
  loadFailed: string | null;
};

const caches = new Map<string, DelegateCache>();
const contextCaches = new Map<string, PluginContext>();
const warnedRules = new Set<string>();

export type PluginContext = {
  rootDir: string;
  tailwindVersion: 3 | 4;
  colors?: ReadonlySet<string>;
  spacingBase?: number;
  fontSizes?: Map<number, string>;
  themeFile?: string;
  prefix?: string;
  resolveColor?: (name: string) => string | null;
  ruleSettings?: Record<
    string,
    { severity: "off" | "warn" | "error"; explicit?: boolean; options?: unknown }
  >;
  overrides?: Array<{ files: string[]; rules: Record<string, unknown> }>;
  available: boolean;
};

function resolveCliPath(): string | null {
  const candidates = [
    fileURLToPath(new URL("../cli.js", import.meta.url)),
    fileURLToPath(new URL("./cli.js", import.meta.url)),
    fileURLToPath(new URL("../dist/cli.js", import.meta.url)),
  ];
  return candidates.find((candidate) => existsSync(candidate)) ?? null;
}

function fileStamp(file: string): { mtimeMs: number; size: number } | null {
  try {
    const info = statSync(file);
    return { mtimeMs: info.mtimeMs, size: info.size };
  } catch {
    return null;
  }
}

type CssFileCache = { files: string[]; dirs: Map<string, number> };
const cssFileLists = new Map<string, CssFileCache>();

function listCssFiles(rootDir: string): string[] {
  const cached = cssFileLists.get(rootDir);
  if (cached) {
    let fresh = true;
    for (const [dir, mtime] of cached.dirs) {
      try {
        if (statSync(dir).mtimeMs !== mtime) {
          fresh = false;
          break;
        }
      } catch {
        fresh = false;
        break;
      }
    }
    if (fresh) return cached.files;
  }
  const files: string[] = [];
  const dirs = new Map<string, number>();
  const skip = new Set([
    "node_modules",
    ".git",
    "dist",
    "build",
    ".next",
    "coverage",
    "vendor",
    ".cache",
    ".turbo",
  ]);
  const walk = (dir: string, depth: number): void => {
    if (depth > 12 || files.length > 5000) return;
    let entries;
    try {
      dirs.set(dir, statSync(dir).mtimeMs);
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        if (skip.has(entry.name)) continue;
        walk(path.join(dir, entry.name), depth + 1);
      } else if (entry.isFile() && entry.name.endsWith(".css")) {
        files.push(path.join(dir, entry.name));
      }
    }
  };
  walk(rootDir, 0);
  const cache = { files, dirs };
  cssFileLists.set(rootDir, cache);
  return files;
}

function configFingerprint(rootDir: string): string {
  const parts: string[] = [];
  for (const name of [
    ...CONFIG_FILES,
    "tailwind.config.js",
    "tailwind.config.ts",
    "tailwind.config.mjs",
    "tailwind.config.cjs",
  ]) {
    const stamp = fileStamp(path.join(rootDir, name));
    parts.push(`${name}:${stamp ? `${stamp.size}:${stamp.mtimeMs}` : "-"}`);
  }
  for (const cssFile of listCssFiles(rootDir)) {
    const stamp = fileStamp(cssFile);
    parts.push(`${cssFile}:${stamp ? `${stamp.size}:${stamp.mtimeMs}` : "-"}`);
  }
  return parts.join("|");
}

type PluginRawConfig = {
  rules?: Record<string, unknown>;
  overrides?: Array<{ files: string[]; rules: Record<string, unknown> }>;
};

function readRawConfig(rootDir: string): PluginRawConfig | null {
  const candidates = ["twlinter.config.json", ".twlintrc.json", ".twlintrc", "twlinter.json"];
  for (const name of candidates) {
    const file = path.join(rootDir, name);
    if (!existsSync(file)) continue;
    try {
      const parsed = JSON.parse(readFileSync(file, "utf8")) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return normalizeRawConfig(parsed as Record<string, unknown>);
      }
    } catch {
      return null;
    }
  }
  const packagePath = path.join(rootDir, "package.json");
  if (!existsSync(packagePath)) return null;
  try {
    const manifest = JSON.parse(readFileSync(packagePath, "utf8")) as Record<string, unknown>;
    const config = manifest.twlinter;
    if (config && typeof config === "object" && !Array.isArray(config)) {
      return normalizeRawConfig(config as Record<string, unknown>);
    }
  } catch {
    return null;
  }
  return null;
}

function normalizeRawConfig(config: Record<string, unknown>): PluginRawConfig {
  const rules =
    config.rules && typeof config.rules === "object" && !Array.isArray(config.rules)
      ? (config.rules as Record<string, unknown>)
      : undefined;
  const overrides: PluginRawConfig["overrides"] = [];
  if (Array.isArray(config.overrides)) {
    for (const entry of config.overrides) {
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
      const record = entry as Record<string, unknown>;
      if (!Array.isArray(record.files)) continue;
      const files = record.files.filter((file): file is string => typeof file === "string");
      if (files.length === 0) continue;
      const overrideRules =
        record.rules && typeof record.rules === "object" && !Array.isArray(record.rules)
          ? (record.rules as Record<string, unknown>)
          : {};
      overrides.push({ files, rules: overrideRules });
    }
  }
  return {
    ...(rules ? { rules } : {}),
    ...(overrides.length > 0 ? { overrides } : {}),
  };
}

function normalizePluginSetting(
  raw: unknown,
  fallbackSeverity: "off" | "warn" | "error",
): { severity: "off" | "warn" | "error"; options?: unknown } | null {
  const severity = (value: unknown): "off" | "warn" | "error" | null =>
    value === "off" || value === "warn" || value === "error" ? value : null;
  if (raw === false) return { severity: "off" };
  if (raw === true) return { severity: fallbackSeverity === "off" ? "warn" : fallbackSeverity };
  const scalar = severity(raw);
  if (scalar) return { severity: scalar };
  if (Array.isArray(raw) && raw.length === 2) {
    const parsed = severity(raw[0]);
    if (parsed) {
      return {
        severity: parsed,
        ...(raw[1] !== undefined ? { options: raw[1] } : {}),
      };
    }
  }
  return null;
}

function buildRuleSettings(
  rootDir: string,
  baseRules?: Array<{
    id?: string;
    severity?: "off" | "warn" | "error";
    explicit?: boolean;
    options?: unknown;
  }>,
): {
  ruleSettings: NonNullable<PluginContext["ruleSettings"]>;
  overrides: PluginContext["overrides"];
} {
  const ruleSettings: NonNullable<PluginContext["ruleSettings"]> = {};
  for (const rule of baseRules ?? []) {
    if (!rule.id || !rule.severity) continue;
    ruleSettings[rule.id] = {
      severity: rule.severity,
      ...(rule.explicit !== undefined ? { explicit: rule.explicit } : {}),
      ...(rule.options !== undefined ? { options: rule.options } : {}),
    };
  }
  const raw = readRawConfig(rootDir);
  if (raw?.rules) {
    for (const [id, setting] of Object.entries(raw.rules)) {
      const fallback = ruleSettings[id]?.severity ?? "warn";
      const parsed = normalizePluginSetting(setting, fallback);
      if (!parsed) continue;
      ruleSettings[id] = {
        severity: parsed.severity,
        explicit: true,
        ...(parsed.options !== undefined ? { options: parsed.options } : {}),
      };
    }
  }
  return { ruleSettings, overrides: raw?.overrides };
}

function looksLikeTailwindProject(dir: string): boolean {
  const packagePath = path.join(dir, "package.json");
  if (existsSync(packagePath)) {
    try {
      const text = readFileSync(packagePath, "utf8");
      if (/tailwindcss|twlinter/.test(text)) return true;
    } catch {
      // continue with filesystem probes
    }
  }
  return (
    existsSync(path.join(dir, "node_modules", "tailwindcss")) ||
    existsSync(path.join(dir, "tailwind.config.js")) ||
    existsSync(path.join(dir, "tailwind.config.ts")) ||
    existsSync(path.join(dir, "tailwind.config.mjs")) ||
    existsSync(path.join(dir, "tailwind.config.cjs")) ||
    existsSync(path.join(dir, "twlinter.config.json")) ||
    existsSync(path.join(dir, ".twlintrc.json")) ||
    existsSync(path.join(dir, ".twlintrc"))
  );
}

function findProjectRoot(file: string): string {
  if (!file || !path.isAbsolute(file)) return process.cwd();
  let current = path.dirname(file);
  while (true) {
    if (looksLikeTailwindProject(current)) return current;
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return process.cwd();
}

function parseJsonOutput(
  stdout: string,
  stderr: string,
  command: string,
): Record<string, unknown> | null {
  if (stdout.trim()) {
    try {
      return JSON.parse(stdout) as Record<string, unknown>;
    } catch (error) {
      throw new Error(
        `twlinter delegated CLI returned invalid JSON (${error instanceof Error ? error.message : error}): ${stderr.trim() || stdout.slice(0, 200)}`,
      );
    }
  }
  const detail = stderr.trim() || `command ${command} produced no output`;
  throw new Error(detail);
}

function runCliJson(args: string[], rootDir: string): Record<string, unknown> {
  const cliPath = resolveCliPath();
  if (!cliPath) throw new Error("could not locate twlinter cli.js for plugin delegation");
  let stdout = "";
  let stderr = "";
  try {
    stdout = execFileSync(process.execPath, [cliPath, ...args], {
      cwd: rootDir,
      encoding: "utf8",
      maxBuffer: 256 * 1024 * 1024,
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch (error) {
    const execError = error as {
      stdout?: string;
      stderr?: string;
      status?: number;
      message?: string;
    };
    // Exit 1 means findings were reported; its JSON still lands on stdout.
    if (execError.status === 1 && typeof execError.stdout === "string" && execError.stdout.trim()) {
      stdout = execError.stdout;
      stderr = execError.stderr ?? "";
    } else {
      const detail =
        (execError.stderr ?? "").trim() || execError.message || `exit code ${execError.status}`;
      throw new Error(detail);
    }
  }
  const parsed = parseJsonOutput(stdout, stderr, `twlinter ${args.join(" ")}`);
  if (!parsed) throw new Error("empty delegated report");
  return parsed;
}

function diagnosticsFromPayload(payload: Record<string, unknown>): Diagnostic[] {
  return Array.isArray(payload.diagnostics) ? (payload.diagnostics as Diagnostic[]) : [];
}

function storeDiagnostics(
  cache: DelegateCache,
  relativeFile: string,
  diagnostics: Diagnostic[],
  failedRules: FailedRule[] = [],
): void {
  const byRule = new Map<string, Diagnostic[]>();
  for (const diagnostic of diagnostics) {
    if (!CONTEXT_RULE_IDS.has(diagnostic.rule)) continue;
    const list = byRule.get(diagnostic.rule) ?? [];
    list.push(diagnostic);
    byRule.set(diagnostic.rule, list);
  }
  for (const failed of failedRules) cache.failedRules.set(failed.id, failed.message);
  const key = relativeFile.split(path.sep).join("/");
  const existing = cache.files.get(key);
  const stamp = fileStamp(path.resolve(cache.rootDir, key));
  cache.files.set(key, {
    mtimeMs: stamp?.mtimeMs ?? existing?.mtimeMs ?? 0,
    size: stamp?.size ?? existing?.size ?? 0,
    byRule,
  });
}

function loadDelegate(rootDir: string): DelegateCache | null {
  if (process.env.TWLINTER_DELEGATE === "0") return null;
  try {
    const payload = runCliJson(
      ["--json", "--root", rootDir, "--workers", "1", "--include-file-list"],
      rootDir,
    );
    const cache: DelegateCache = {
      rootDir,
      fingerprint: configFingerprint(rootDir),
      files: new Map(),
      failedRules: new Map(),
      loadFailed: null,
    };
    const skipped = payload.rules as { skipped?: SkippedRule[]; failed?: FailedRule[] } | undefined;
    for (const rule of skipped?.failed ?? []) cache.failedRules.set(rule.id, rule.message);
    for (const rule of skipped?.skipped ?? []) {
      if (rule.reason.startsWith("rule threw:")) cache.failedRules.set(rule.id, rule.reason);
    }
    if (Array.isArray(payload.skippedFiles)) {
      for (const skippedFile of payload.skippedFiles as Array<{
        file: string;
        reason: string;
        message?: string;
      }>) {
        if (skippedFile.reason === "not-relevant") continue;
        const rel = skippedFile.file.split(path.sep).join("/");
        const entry = cache.files.get(rel);
        if (entry) continue;
        cache.files.set(rel, {
          mtimeMs: fileStamp(path.resolve(rootDir, rel))?.mtimeMs ?? 0,
          size: fileStamp(path.resolve(rootDir, rel))?.size ?? 0,
          byRule: new Map(),
        });
      }
    }
    if (Array.isArray(payload.files)) {
      for (const file of payload.files) {
        if (typeof file !== "string") continue;
        const key = file.split(path.sep).join("/");
        const stamp = fileStamp(path.resolve(rootDir, key));
        cache.files.set(key, {
          mtimeMs: stamp?.mtimeMs ?? 0,
          size: stamp?.size ?? 0,
          byRule: new Map(),
        });
      }
    }
    const diagnostics = diagnosticsFromPayload(payload);
    const byFile = new Map<string, Diagnostic[]>();
    for (const diagnostic of diagnostics) {
      const list = byFile.get(diagnostic.file) ?? [];
      list.push(diagnostic);
      byFile.set(diagnostic.file, list);
    }
    for (const [file, list] of byFile) {
      storeDiagnostics(cache, file, list, []);
    }
    // Mark all non-diagnostic files cached as empty via mtime on demand; files
    // with no diagnostics will be refreshed if asked for and not in cache.
    caches.set(rootDir, cache);
    return cache;
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    const warnKey = `load-failed:${rootDir}`;
    if (!warnedRules.has(warnKey)) {
      warnedRules.add(warnKey);
      process.stderr.write(`twlinter: delegated CLI failed for ${rootDir}: ${detail}\n`);
    }
    const failed: DelegateCache = {
      rootDir,
      fingerprint: configFingerprint(rootDir),
      files: new Map(),
      failedRules: new Map(),
      loadFailed: detail,
    };
    caches.set(rootDir, failed);
    return failed;
  }
}

function refreshFile(cache: DelegateCache, relativeFile: string): void {
  const normalized = relativeFile.split(path.sep).join("/");
  try {
    const payload = runCliJson(
      ["--json", "--root", cache.rootDir, "--files", normalized, "--workers", "1", "--no-cache"],
      cache.rootDir,
    );
    const diagnostics = diagnosticsFromPayload(payload);
    const skipped = payload.rules as { failed?: FailedRule[] } | undefined;
    storeDiagnostics(cache, normalized, diagnostics, skipped?.failed ?? []);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    process.stderr.write(`twlinter: delegated refresh failed for ${normalized}: ${detail}\n`);
    cache.files.delete(normalized);
  }
}

/** Diagnostics for one rule and file, or an empty list when unavailable. */
export function getDelegatedDiagnostics(file: string, ruleId: string): Diagnostic[] {
  const relativeToRoot = path.isAbsolute(file)
    ? path.relative(findProjectRoot(file), file).split(path.sep).join("/")
    : file.split(path.sep).join("/");
  const rootDir = path.isAbsolute(file) ? findProjectRoot(file) : process.cwd();

  let cache = caches.get(rootDir);
  const fingerprint = configFingerprint(rootDir);
  if (!cache || cache.fingerprint !== fingerprint || cache.loadFailed) {
    cache = loadDelegate(rootDir) ?? undefined;
  }
  if (!cache) return [];
  if (cache.loadFailed) {
    const key = `load:${rootDir}`;
    if (!warnedRules.has(key)) {
      warnedRules.add(key);
      process.stderr.write(`twlinter: context rules unavailable (${cache.loadFailed})\n`);
    }
    return [];
  }

  const failure = cache.failedRules.get(ruleId);
  if (failure && !warnedRules.has(ruleId)) {
    warnedRules.add(ruleId);
    process.stderr.write(`twlinter: rule "${ruleId}" failed (${failure})\n`);
  }

  const normalized = relativeToRoot;
  const stamp = fileStamp(path.resolve(rootDir, normalized));
  const entry = cache.files.get(normalized);
  if (!entry || (stamp && (entry.mtimeMs !== stamp.mtimeMs || entry.size !== stamp.size))) {
    refreshFile(cache, normalized);
  }
  return cache.files.get(normalized)?.byRule.get(ruleId) ?? [];
}

/** Resolve project context (v3/v4 + theme snapshot) for in-process text rules. */
export function getPluginContext(file: string): PluginContext {
  const rootDir = findProjectRoot(file);
  const fingerprint = configFingerprint(rootDir);
  const cached = contextCaches.get(rootDir);
  if (
    cached &&
    (cached as PluginContext & { __fingerprint?: string }).__fingerprint === fingerprint
  ) {
    return cached;
  }

  const rawSettings = buildRuleSettings(rootDir);
  let context: PluginContext = {
    rootDir,
    tailwindVersion: 4,
    available: false,
    ...(Object.keys(rawSettings.ruleSettings).length > 0
      ? { ruleSettings: rawSettings.ruleSettings }
      : {}),
    ...(rawSettings.overrides && rawSettings.overrides.length > 0
      ? { overrides: rawSettings.overrides }
      : {}),
  };
  if (process.env.TWLINTER_DELEGATE !== "0" && existsSync(path.join(rootDir, "package.json"))) {
    try {
      const payload = runCliJson(["--doctor", "--json", "--root", rootDir], rootDir);
      const tailwind = payload.tailwind as { major?: number } | null;
      const theme = payload.theme as
        | {
            colors?: string[];
            colorValues?: Record<string, string>;
            spacingBase?: number;
            fontSizes?: Array<[number, string]>;
            prefix?: string;
            file?: string;
          }
        | undefined;
      const version = tailwind?.major === 3 ? 3 : 4;
      const configRules = Array.isArray(payload.configRules)
        ? (payload.configRules as Array<{
            id?: string;
            severity?: "off" | "warn" | "error";
            explicit?: boolean;
            options?: unknown;
          }>)
        : [];
      const doctorSettings = buildRuleSettings(rootDir, configRules);
      context = {
        rootDir,
        tailwindVersion: version,
        ...(Object.keys(doctorSettings.ruleSettings).length > 0
          ? { ruleSettings: doctorSettings.ruleSettings }
          : {}),
        ...(doctorSettings.overrides && doctorSettings.overrides.length > 0
          ? { overrides: doctorSettings.overrides }
          : {}),
        ...(theme?.colors ? { colors: new Set(theme.colors) } : {}),
        ...(theme?.spacingBase !== undefined ? { spacingBase: theme.spacingBase } : {}),
        ...(theme?.fontSizes ? { fontSizes: new Map(theme.fontSizes) } : {}),
        ...(theme?.prefix ? { prefix: theme.prefix } : {}),
        ...(theme?.file ? { themeFile: theme.file } : {}),
        ...(theme?.colorValues
          ? {
              resolveColor: (name: string) => {
                const value = theme.colorValues?.[name];
                return typeof value === "string" ? value : null;
              },
            }
          : {}),
        available: payload.ok === true,
      };
    } catch {
      // Fall back to defaults; text rules still run.
    }
  }
  (context as PluginContext & { __fingerprint?: string }).__fingerprint = fingerprint;
  contextCaches.set(rootDir, context);
  return context;
}

export function getPluginRuleSetting(
  file: string,
  ruleId: string,
): { severity: "off" | "warn" | "error"; explicit?: boolean; options?: unknown } | undefined {
  const context = getPluginContext(file);
  let setting = context.ruleSettings?.[ruleId];
  if (context.overrides && context.overrides.length > 0) {
    const relative = path.isAbsolute(file)
      ? path.relative(context.rootDir, file).split(path.sep).join("/")
      : file.split(path.sep).join("/");
    for (const override of context.overrides) {
      if (!override.files.some((pattern) => matchesFilePattern(relative, pattern))) continue;
      if (!Object.prototype.hasOwnProperty.call(override.rules, ruleId)) continue;
      const parsed = normalizePluginSetting(
        override.rules[ruleId],
        setting?.severity === "error" ? "error" : "warn",
      );
      if (!parsed) continue;
      setting = {
        severity: parsed.severity,
        explicit: true,
        ...(parsed.options !== undefined ? { options: parsed.options } : {}),
      };
    }
  }
  return setting;
}

/** Force delegate/context caches to reload (used by tests and hosts). */
export function resetDelegateForTesting(): void {
  caches.clear();
  contextCaches.clear();
  warnedRules.clear();
  cssFileLists.clear();
}
