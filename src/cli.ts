#!/usr/bin/env node

import { createRequire } from "node:module";
import { existsSync, realpathSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { TwlinterError, UsageError, errorMessage } from "./core/errors.js";

import type { Diagnostic, LintResult } from "./types.js";
import type { ResolvedConfig } from "./rules/config.js";

const require = createRequire(import.meta.url);
const { version } = require("../package.json") as { version: string };

export const HELP = `Usage: twlinter [path...] [options]

Scan a project for Tailwind CSS issues. Zero config by default.

Input:
  <path>                 File or directory to scan (default: current directory)
  --root <dir>           Explicit project root (independent of cwd)
  --files <list>         Explicit file paths/globs (comma-separated, repeatable)
  --stdin                Read newline-separated file paths from stdin
  --changed              Scan files changed in git (working tree + untracked)
  --staged               Scan staged git files
  --config <path>        Use a specific config file
  --no-config            Ignore config files and use rule defaults
  --all                  Run every rule, ignoring the config (used by the plugin)

Output:
  --json                 Print the report as JSON (same as --format json)
  --format <fmt>         pretty (default), json, agent, github, sarif, ndjson
  --quiet                Hide warnings from output (still counted; exits nonzero)
  --max-warnings <n>     Fail when more than n warnings are reported (-1 to allow any)
  --no-color             Disable ANSI color (auto-off when stdout is not a TTY)
  --color                Force ANSI color
  --output-file <path>   Write the report to a file instead of stdout
  --no-timing            Omit volatile timing from output (deterministic JSON)
  --explain              Explain which rules ran, were off, failed, or were skipped
  --print-config         Print the effective resolved configuration as JSON
  --include-file-list    Include the scanned file list in JSON output

Fixes:
  --fix                  Apply safe fixes (converges to a fixpoint, verifies files)
  --dry-run, --diff      Show planned fixes without writing files
  --force                Allow overwriting read-only files with --fix

Baseline:
  --baseline <path>      Baseline file (default: twlinter-baseline.json)
  --suppress-all         Write current findings to the baseline and suppress them
  --prune-baseline       Remove stale baseline entries
  --report-baselined     Include baselined findings in output and exit code
  --no-baseline          Ignore any baseline file

Performance:
  --cache / --no-cache   Enable/disable persistent incremental cache (CLI default: on)
  --cache-dir <dir>      Override cache directory
  --workers <n>          Worker override (1 = in-process; default sized by work)

Discovery:
  --doctor               Report the detected project and which rules can run
  --rules                List every rule with capability and default severity
  --daemon               Run a warm stdio NDJSON server (reuses state/cache)
  --mcp                  Run an MCP stdio server (fix opt-in)
  --rule <id>            With --rules, show metadata for one rule

Other:
  -h, --help             Show this help
  -v, --version          Show the version

Exit codes:
  0  clean (or warnings within --max-warnings)
  1  findings, pending --dry-run changes, or warning threshold exceeded
  2  usage/config/project error, partial/unsafe run, or doctor unhealthy

Suppressions:
  // twlint-disable-next-line rule-a, rule-b
  // twlint-disable-line rule-a
  // twlint-disable rule-a
  // twlint-enable rule-a
`;

export type OutputFormat = "pretty" | "json" | "agent" | "github" | "sarif" | "ndjson";

export type CliOptions = {
  fix: boolean;
  dryRun: boolean;
  quiet: boolean;
  maxWarnings?: number;
  format: OutputFormat;
  doctor: boolean;
  rules: boolean;
  rule?: string;
  explain: boolean;
  printConfig: boolean;
  all: boolean;
  noConfig: boolean;
  configPath?: string;
  rootDir?: string;
  paths: string[];
  files: string[];
  stdin: boolean;
  changed: boolean;
  staged: boolean;
  noColor: boolean;
  color: boolean;
  outputFile?: string;
  deterministic: boolean;
  cache: boolean;
  cacheDir?: string;
  workers?: number;
  force: boolean;
  baselinePath?: string;
  suppressAll: boolean;
  pruneBaseline: boolean;
  reportBaselined: boolean;
  noBaseline: boolean;
  daemon: boolean;
  mcp: boolean;
  includeFileList: boolean;
};

const VALUE_FLAGS = new Set([
  "--format",
  "--max-warnings",
  "--config",
  "--root",
  "--files",
  "--output-file",
  "--cache-dir",
  "--workers",
  "--rule",
  "--baseline",
]);

function requireValue(flag: string, args: string[], index: number): string {
  const value = args[index];
  if (!value || VALUE_FLAGS.has(value) || value === "--" || value.startsWith("--")) {
    throw new UsageError(`${flag} requires a value.`);
  }
  return value;
}

export function parseArgs(args: string[]): CliOptions | "help" | "version" {
  const options: CliOptions = {
    fix: false,
    dryRun: false,
    quiet: false,
    format: "pretty",
    doctor: false,
    rules: false,
    explain: false,
    printConfig: false,
    all: false,
    noConfig: false,
    paths: [],
    files: [],
    stdin: false,
    changed: false,
    staged: false,
    noColor: false,
    color: false,
    deterministic: false,
    cache: true,
    force: false,
    suppressAll: false,
    pruneBaseline: false,
    reportBaselined: false,
    noBaseline: false,
    daemon: false,
    mcp: false,
    includeFileList: false,
  };
  let afterDoubleDash = false;

  const addFiles = (value: string) => {
    if (value === "-") {
      options.stdin = true;
      return;
    }
    const parts: string[] = [];
    let current = "";
    let braceDepth = 0;
    for (const char of value) {
      if (char === "{") braceDepth++;
      else if (char === "}" && braceDepth > 0) braceDepth--;
      if (char === "," && braceDepth === 0) {
        parts.push(current);
        current = "";
      } else {
        current += char;
      }
    }
    parts.push(current);
    for (const item of parts) {
      const trimmed = item.trim();
      if (trimmed) options.files.push(trimmed);
    }
  };

  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (afterDoubleDash) {
      options.paths.push(arg);
      continue;
    }
    if (arg === "--") {
      afterDoubleDash = true;
      continue;
    }
    if (!arg.startsWith("-") || arg === "-") {
      if (arg === "-") {
        options.stdin = true;
      } else {
        options.paths.push(arg);
      }
      continue;
    }

    const eq = arg.indexOf("=");
    const flag = eq !== -1 ? arg.slice(0, eq) : arg;
    const inlineValue = eq !== -1 ? arg.slice(eq + 1) : undefined;
    const takeValue = (): string => {
      if (inlineValue !== undefined) {
        if (!inlineValue) throw new UsageError(`${flag} requires a value.`);
        return inlineValue;
      }
      const value = requireValue(flag, args, i + 1);
      i++;
      return value;
    };

    switch (flag) {
      case ".":
        break;
      case "--fix":
        options.fix = true;
        break;
      case "--dry-run":
      case "--diff":
        options.dryRun = true;
        break;
      case "--json":
        options.format = "json";
        break;
      case "--quiet":
        options.quiet = true;
        break;
      case "--format": {
        const value = takeValue();
        if (
          value !== "pretty" &&
          value !== "json" &&
          value !== "agent" &&
          value !== "github" &&
          value !== "sarif" &&
          value !== "ndjson"
        ) {
          throw new UsageError(
            `Unknown format: ${value}. Use pretty, json, agent, github, sarif, or ndjson.`,
          );
        }
        options.format = value;
        break;
      }
      case "--max-warnings": {
        const value = takeValue();
        if (!/^-?\d+$/.test(value)) {
          throw new UsageError("--max-warnings expects a whole number of -1 or more.");
        }
        const parsed = Number(value);
        if (!Number.isSafeInteger(parsed) || parsed < -1) {
          throw new UsageError("--max-warnings expects a whole number of -1 or more.");
        }
        options.maxWarnings = parsed;
        break;
      }
      case "--doctor":
        options.doctor = true;
        break;
      case "--rules":
        options.rules = true;
        break;
      case "--rule": {
        options.rule = takeValue();
        break;
      }
      case "--explain":
        options.explain = true;
        break;
      case "--print-config":
        options.printConfig = true;
        break;
      case "--all":
        options.all = true;
        break;
      case "--no-config":
        options.noConfig = true;
        break;
      case "--config": {
        const value = takeValue();
        options.configPath = value;
        break;
      }
      case "--root":
        options.rootDir = takeValue();
        break;
      case "--files":
        addFiles(takeValue());
        break;
      case "--stdin":
        options.stdin = true;
        break;
      case "--changed":
        options.changed = true;
        break;
      case "--staged":
        options.staged = true;
        break;
      case "--no-color":
        options.noColor = true;
        break;
      case "--color":
        options.color = true;
        break;
      case "--output-file":
        options.outputFile = takeValue();
        break;
      case "--no-timing":
      case "--deterministic":
        options.deterministic = true;
        break;
      case "--no-cache":
        options.cache = false;
        break;
      case "--cache":
        options.cache = true;
        break;
      case "--cache-dir":
        options.cacheDir = takeValue();
        break;
      case "--workers": {
        const value = takeValue();
        if (!/^\d+$/.test(value) || Number(value) < 1) {
          throw new UsageError("--workers expects a positive whole number.");
        }
        options.workers = Number(value);
        break;
      }
      case "--force":
        options.force = true;
        break;
      case "--baseline":
        options.baselinePath = takeValue();
        break;
      case "--suppress-all":
        options.suppressAll = true;
        break;
      case "--prune-baseline":
        options.pruneBaseline = true;
        break;
      case "--report-baselined":
        options.reportBaselined = true;
        break;
      case "--no-baseline":
        options.noBaseline = true;
        break;
      case "--daemon":
        options.daemon = true;
        break;
      case "--mcp":
        options.mcp = true;
        break;
      case "--include-file-list":
        options.includeFileList = true;
        break;
      case "--help":
      case "-h":
        return "help";
      case "--version":
      case "-v":
        return "version";
      default:
        throw new UsageError(`Unknown option: ${arg}`);
    }
  }

  if (options.fix && options.dryRun) {
    throw new UsageError("Use either --fix or --dry-run, not both.");
  }
  if (options.noColor && options.color) {
    throw new UsageError("Use either --color or --no-color, not both.");
  }
  if (options.all && options.configPath) {
    throw new UsageError("--all ignores config and cannot be combined with --config.");
  }
  if (options.all && options.noConfig) {
    throw new UsageError("--all and --no-config cannot be combined.");
  }
  if (options.configPath && options.noConfig) {
    throw new UsageError("--config and --no-config cannot be combined.");
  }
  if (options.changed && options.staged) {
    throw new UsageError("Use either --changed or --staged, not both.");
  }
  if (
    (options.changed || options.staged) &&
    (options.files.length > 0 || options.paths.length > 0 || options.stdin)
  ) {
    throw new UsageError(
      "--changed/--staged cannot be combined with explicit paths, --files, or --stdin.",
    );
  }
  const modes = [
    options.rules || options.rule !== undefined ? "rules" : null,
    options.doctor ? "doctor" : null,
    options.printConfig ? "print-config" : null,
    options.daemon ? "daemon" : null,
    options.mcp ? "mcp" : null,
  ].filter(Boolean);
  if (modes.length > 1) {
    throw new UsageError(`Conflicting modes: ${modes.join(", ")}.`);
  }
  if (modes.length > 0 && (options.fix || options.dryRun)) {
    throw new UsageError(`--fix/--dry-run cannot be combined with --${modes[0]}.`);
  }
  if ((options.daemon || options.mcp) && options.format !== "pretty") {
    throw new UsageError(
      "--daemon/--mcp stream their own protocol and do not combine with --format/--json.",
    );
  }
  if (options.rules && options.format !== "pretty" && options.format !== "json") {
    throw new UsageError("--rules supports --format pretty or json.");
  }
  if (options.printConfig && options.format !== "pretty" && options.format !== "json") {
    throw new UsageError("--print-config supports --format pretty or json.");
  }
  if (options.doctor && options.format !== "pretty" && options.format !== "json") {
    throw new UsageError("--doctor supports --format pretty or json.");
  }

  return options;
}

function optionsForJsonError(args: string[]): { json: boolean; rootDir?: string } {
  let json = false;
  let rootDir: string | undefined;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === "--") break;
    if (arg === "--json") {
      json = true;
    } else if (arg === "--format") {
      const value = args[i + 1];
      if (value !== undefined) {
        json = value === "json";
        i++;
      }
    } else if (arg.startsWith("--format=")) {
      json = arg.slice("--format=".length) === "json";
    } else if (arg === "--root" && args[i + 1]) {
      rootDir = path.resolve(args[i + 1]!);
    } else if (arg.startsWith("--root=")) {
      rootDir = path.resolve(arg.slice("--root=".length));
    }
  }
  return { json, rootDir };
}

/** Visible diagnostics after `--quiet`, if it is set. */
export function visibleDiagnostics(result: LintResult, quiet: boolean): Diagnostic[] {
  return quiet ? result.diagnostics.filter((d) => d.severity === "error") : result.diagnostics;
}

/**
 * Exit code for a run. Errors always fail. Warnings fail while `maxWarnings`
 * is unset (twlinter's strict default); with `--max-warnings` they follow
 * ESLint's threshold instead.
 */
export function exitCodeFor(diagnostics: Diagnostic[], maxWarnings?: number): number {
  const errors = diagnostics.filter((d) => d.severity === "error").length;
  if (errors > 0) return 1;
  if (maxWarnings !== undefined) {
    const warnings = diagnostics.length - errors;
    return maxWarnings >= 0 && warnings > maxWarnings ? 1 : 0;
  }
  return diagnostics.length > 0 ? 1 : 0;
}

export function exitCodeForResult(result: LintResult, maxWarnings?: number): number {
  if (result.status === "error") return 2;
  if (result.status === "empty") return 2;
  if (result.failedRules?.length || result.errors?.length) return 2;
  if (result.pendingChanges && result.pendingChanges > 0) return 1;
  return exitCodeFor(result.diagnostics, maxWarnings);
}

export async function run(args: string[], runtime: { signal?: AbortSignal } = {}): Promise<number> {
  const parsed = parseArgs(args);

  if (parsed === "help") {
    console.log(HELP);
    return 0;
  }
  if (parsed === "version") {
    console.log(version);
    return 0;
  }

  const cwd = process.cwd();
  const { shouldUseColor } = await import("./core/color.js");
  const color = shouldUseColor({
    noColor: parsed.noColor,
    forceColor: parsed.color,
  });

  if (parsed.daemon) {
    const { runDaemon } = await import("./daemon.js");
    return runDaemon({
      defaultRoot: parsed.rootDir ? path.resolve(cwd, parsed.rootDir) : cwd,
    });
  }
  if (parsed.mcp) {
    const { runMcpServer } = await import("./mcp.js");
    return runMcpServer({
      defaultRoot: parsed.rootDir ? path.resolve(cwd, parsed.rootDir) : cwd,
    });
  }

  const { loadConfig } = await import("./rules/load-config.js");
  const { configWarnings, resolveConfig } = await import("./rules/config.js");
  const { RULE_CATALOG, RULE_BY_ID } = await import("./rules/catalog.js");

  let rootDir = parsed.rootDir ? path.resolve(cwd, parsed.rootDir) : cwd;
  let explicitFiles = [...parsed.files];

  if (parsed.stdin) {
    const input = readFileSync(0, "utf8");
    for (const line of input.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (trimmed) explicitFiles.push(trimmed);
    }
  }

  if (parsed.paths.length > 0) {
    const resolvedPaths = parsed.paths.map((entry) => path.resolve(cwd, entry));
    for (const absolute of resolvedPaths) {
      try {
        const stat = await import("node:fs").then((fs) => fs.statSync(absolute));
        if (stat.isDirectory()) {
          const isProjectRoot =
            !parsed.rootDir &&
            resolvedPaths.length === 1 &&
            [
              "package.json",
              "tailwind.config.js",
              "tailwind.config.ts",
              "tailwind.config.mjs",
              "tailwind.config.cjs",
              "twlinter.config.json",
              ".twlintrc.json",
              ".twlintrc",
            ].some((name) => existsSyncAt(path.join(absolute, name)));
          if (isProjectRoot) {
            rootDir = absolute;
          } else {
            explicitFiles.push(relativeOrAbsolute(rootDir, absolute));
          }
        } else {
          explicitFiles.push(relativeOrAbsolute(rootDir, absolute));
        }
      } catch {
        // Engine/explicit collection reports the missing path as a skipped file.
        explicitFiles.push(relativeOrAbsolute(rootDir, absolute));
      }
    }
  }

  const explicitInputMode = parsed.stdin || parsed.files.length > 0 || explicitFiles.length > 0;

  let config: import("./rules/config.js").TwlinterConfig | null | undefined;
  let configPath: string | null = null;
  let configLoadWarnings: string[] = [];
  if (parsed.all) {
    const rules: Record<string, "warn" | "error"> = {};
    for (const meta of RULE_CATALOG) {
      rules[meta.id] = meta.defaultSeverity === "error" ? "error" : "warn";
    }
    config = { rules };
  } else if (parsed.noConfig) {
    config = null;
  } else {
    try {
      const loaded = loadConfig(rootDir, parsed.configPath);
      config = loaded.config;
      configPath = loaded.path;
      configLoadWarnings = loaded.warnings ?? [];
    } catch (error) {
      throw new TwlinterError("CONFIG", errorMessage(error), { cause: error });
    }
  }

  const resolved = resolveConfig(config ?? null);
  const configWarningList = configWarnings(resolved);
  if (
    (parsed.printConfig || parsed.rules || parsed.rule !== undefined) &&
    configWarningList.length > 0
  ) {
    throw new TwlinterError("CONFIG", configWarningList.join("\n"));
  }

  if (parsed.printConfig) {
    const payload = {
      schemaVersion: 1,
      root: rootDir,
      configPath,
      config: config ?? null,
      rules: resolved.all.map((rule) => ({
        id: rule.meta.id,
        severity: rule.severity,
        defaultSeverity: rule.meta.defaultSeverity,
        capability: rule.meta.capability,
        explicit: rule.explicit,
        ...(rule.options !== undefined ? { options: rule.options } : {}),
      })),
      overrides: config?.overrides ?? [],
    };
    const output =
      parsed.format === "json"
        ? JSON.stringify(payload, null, 2)
        : JSON.stringify(payload, null, 2);
    return emit(output, parsed.outputFile, 0);
  }

  if (parsed.rules || parsed.rule !== undefined) {
    if (parsed.rule !== undefined && !RULE_BY_ID.has(parsed.rule)) {
      throw new UsageError(`Unknown rule: ${parsed.rule}. Run \`twlinter --rules\` to list rules.`);
    }
    let rules = resolved.all
      .filter((rule) => parsed.rule === undefined || rule.meta.id === parsed.rule)
      .map((rule) => ({
        id: rule.meta.id,
        description: rule.meta.description,
        capability: rule.meta.capability,
        severity: rule.severity,
        defaultSeverity: rule.meta.defaultSeverity,
        explicit: rule.explicit,
        status: rule.severity === "off" ? ("off" as const) : ("active" as const),
      }));
    let output: string;
    if (parsed.format === "json") {
      const payload = {
        schemaVersion: 1,
        toolVersion: version,
        rules: rules.map((rule) => {
          const meta = RULE_BY_ID.get(rule.id)!;
          return {
            id: meta.id,
            description: meta.description,
            type: meta.type,
            defaultSeverity: meta.defaultSeverity,
            severity: rule.severity,
            capability: meta.capability,
            fixable: meta.fixable ?? null,
            hasSuggestions: meta.hasSuggestions ?? false,
            optionsSchema: meta.schema ?? [],
            docsUrl: `https://github.com/tinyfroggy/twlint#readme`,
          };
        }),
      };
      output = JSON.stringify(payload, null, 2);
    } else {
      const { renderRules } = await import("./reporters/doctor.js");
      output = renderRules(rules, { color });
    }
    return emit(output, parsed.outputFile, 0);
  }

  if (parsed.doctor) {
    const { runDoctor } = await import("./core/doctor.js");
    const report = await runDoctor(
      rootDir,
      config ?? null,
      config?.cssEntry ? { cssEntry: config.cssEntry } : {},
    );
    for (const warning of configLoadWarnings) {
      if (!report.warnings.includes(warning)) report.warnings.push(warning);
    }
    let output: string;
    if (parsed.format === "json") {
      output = JSON.stringify(report, null, 2);
    } else {
      const { renderDoctor } = await import("./reporters/doctor.js");
      output = renderDoctor(report, { color, rootDir });
    }
    return emit(output, parsed.outputFile, report.ok ? 0 : 2);
  }

  if (parsed.explain && parsed.format !== "pretty" && parsed.format !== "json") {
    throw new UsageError("--explain supports --format pretty or json.");
  }

  const { lintProject } = await import("./core/lint-project.js");
  const result = await lintProject({
    rootDir,
    fix: parsed.fix,
    dryRun: parsed.dryRun,
    config: config ?? null,
    ...(configPath ? { configPath: configPath ?? undefined } : {}),
    ...(explicitInputMode ? { files: explicitFiles } : {}),
    ...(parsed.changed ? { changed: true } : {}),
    ...(parsed.staged ? { staged: true } : {}),
    ...(parsed.workers !== undefined ? { workers: parsed.workers } : {}),
    ...(parsed.cache === false ? { cache: false } : { cache: true }),
    ...(parsed.cacheDir ? { cacheDir: path.resolve(cwd, parsed.cacheDir) } : {}),
    force: parsed.force,
    ...(parsed.baselinePath ? { baselinePath: parsed.baselinePath } : {}),
    ...(parsed.suppressAll ? { suppressAll: true } : {}),
    ...(parsed.pruneBaseline ? { pruneBaseline: true } : {}),
    ...(parsed.reportBaselined ? { includeBaselined: true } : {}),
    ...(parsed.noBaseline ? { noBaseline: true } : {}),
    deterministic: parsed.deterministic,
    includeFileList: parsed.includeFileList,
    cleanupTemp: parsed.fix,
    ...(runtime.signal ? { signal: runtime.signal } : {}),
    ...(configLoadWarnings.length ? { initialWarnings: configLoadWarnings } : {}),
  });

  const allDiagnostics = result.diagnostics;
  const visible = visibleDiagnostics(result, parsed.quiet);
  const totalWarnings = allDiagnostics.filter((d) => d.severity !== "error").length;
  const visibleWarnings = visible.filter((d) => d.severity !== "error").length;
  const hiddenWarnings = totalWarnings - visibleWarnings;

  let explained: Array<{ id: string; status: string; reason?: string }> | undefined;
  if (parsed.explain) {
    explained = buildExplain(result, config ?? null, listRulesFromCatalog(resolved));
  }

  const reportResult: LintResult = {
    ...result,
    diagnostics: parsed.quiet ? visible : result.diagnostics,
    ...(hiddenWarnings > 0 ? { hiddenWarnings, totalWarnings } : {}),
    ...(explained ? { explain: explained } : {}),
  };

  let output: string;
  if (parsed.format === "pretty") {
    const { renderPretty } = await import("./reporters/pretty.js");
    const { renderDiff } = await import("./reporters/diff.js");
    if (parsed.dryRun) {
      const diff = renderDiff(result.changes ?? [], { rootDir });
      const summary = renderPretty(reportResult, { color, rootDir });
      output = diff ? `${diff}\n\n${summary}` : summary;
    } else {
      output = renderPretty(reportResult, { color, rootDir });
    }
  } else if (parsed.format === "json") {
    const { renderJson } = await import("./reporters/json.js");
    output = renderJson(reportResult, { rootDir });
  } else if (parsed.format === "agent") {
    const { renderAgent } = await import("./reporters/agent.js");
    output = renderAgent(reportResult, { rootDir });
  } else if (parsed.format === "github") {
    const { renderGithub } = await import("./reporters/github.js");
    output = renderGithub(reportResult, { rootDir });
  } else if (parsed.format === "sarif") {
    const { renderSarif } = await import("./reporters/sarif.js");
    output = renderSarif(reportResult, { rootDir });
  } else {
    const { renderNdjson } = await import("./reporters/ndjson.js");
    output = renderNdjson(reportResult, { rootDir });
  }

  if (parsed.explain && parsed.format === "pretty") {
    const lines = explained!.map((entry) =>
      entry.status === "ran"
        ? `  ran     ${entry.id}`
        : entry.status === "off"
          ? `  off     ${entry.id}${entry.reason ? ` — ${entry.reason}` : ""}`
          : entry.status === "skipped" || entry.status === "failed"
            ? `  ${entry.status} ${entry.id}${entry.reason ? ` — ${entry.reason}` : ""}`
            : `  ${entry.status} ${entry.id}${entry.reason ? ` — ${entry.reason}` : ""}`,
    );
    output += `\n\nRule report:\n${lines.join("\n")}`;
  }

  const code = exitCodeForResult(
    { ...result, diagnostics: allDiagnostics, ...(explained ? { explain: explained } : {}) },
    parsed.maxWarnings,
  );
  void configWarningList;
  void totalWarnings;
  return emit(output, parsed.outputFile, code);
}

function listRulesFromCatalog(
  resolved: ResolvedConfig,
): Array<{ id: string; severity: string; description: string; capability: string }> {
  return resolved.all.map((rule) => ({
    id: rule.meta.id,
    severity: rule.severity,
    description: rule.meta.description,
    capability: rule.meta.capability,
  }));
}

function buildExplain(
  result: LintResult,
  _config: import("./rules/config.js").TwlinterConfig | null,
  rules: Array<{ id: string; severity: string }>,
): Array<{ id: string; status: string; reason?: string }> {
  const ran = new Set(result.ranRules);
  const skipped = new Map((result.skippedRules ?? []).map((item) => [item.id, item]));
  const failed = new Map((result.failedRules ?? []).map((item) => [item.id, item]));
  return rules.map((rule) => {
    if (failed.has(rule.id)) {
      return { id: rule.id, status: "failed", reason: failed.get(rule.id)!.message };
    }
    if (skipped.has(rule.id) && ran.has(rule.id)) {
      return { id: rule.id, status: "partial", reason: skipped.get(rule.id)!.reason };
    }
    if (skipped.has(rule.id)) {
      return { id: rule.id, status: "skipped", reason: skipped.get(rule.id)!.reason };
    }
    if (ran.has(rule.id)) return { id: rule.id, status: "ran" };
    if (rule.severity === "off") return { id: rule.id, status: "off" };
    return { id: rule.id, status: "idle", reason: "no findings" };
  });
}

function existsSyncAt(file: string): boolean {
  return existsSync(file);
}

function relativeOrAbsolute(rootDir: string, absolute: string): string {
  const relative = path.relative(rootDir, absolute);
  if (relative === "") return ".";
  return relative.startsWith("..") ? absolute : relative.split(path.sep).join("/");
}

function emit(output: string, outputFile: string | undefined, code: number): number {
  if (outputFile) {
    const target = path.resolve(process.cwd(), outputFile);
    try {
      writeFileSync(target, output.endsWith("\n") ? output : `${output}\n`);
    } catch (error) {
      throw new TwlinterError(
        "IO",
        `could not write output file ${target}: ${errorMessage(error)}`,
        { cause: error },
      );
    }
  } else if (output.length > 0) {
    console.log(output);
  }
  return code;
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const controller = new AbortController();
  let interrupted = false;
  const onSignal = (signal: NodeJS.Signals) => {
    if (interrupted) return;
    interrupted = true;
    controller.abort();
    process.exitCode = signal === "SIGINT" ? 130 : 143;
  };
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);

  const jsonError = optionsForJsonError(args).json;
  const rootDir = optionsForJsonError(args).rootDir;
  try {
    const code = await run(args, { signal: controller.signal });
    if (!interrupted) process.exitCode = code;
  } catch (error: unknown) {
    const message = errorMessage(error);
    const code = error instanceof TwlinterError ? error.code : "INTERNAL";
    if (jsonError) {
      const { renderJsonError } = await import("./reporters/json.js");
      const output = renderJsonError({ code, message }, { rootDir, toolVersion: version });
      const outputFile = outputFileFromArgs(args);
      if (outputFile) {
        try {
          writeFileSync(path.resolve(process.cwd(), outputFile), `${output}\n`);
        } catch {
          console.log(output);
        }
      } else {
        console.log(output);
      }
    } else {
      console.error(`twlinter: ${message}`);
    }
    if (!interrupted) process.exitCode = 2;
  } finally {
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
  }
}

function outputFileFromArgs(args: string[]): string | undefined {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === "--output-file" && args[i + 1]) return args[i + 1];
    if (arg.startsWith("--output-file=")) return arg.slice("--output-file=".length);
    if (arg === "--") break;
  }
  return undefined;
}

const invokedDirectly = (() => {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    const entryReal = realpathSync(path.resolve(entry));
    const moduleReal = realpathSync(fileURLToPath(import.meta.url));
    if (entryReal === moduleReal) return true;
  } catch {
    // Fall back to URL comparison if realpath fails.
  }
  return pathToFileURL(path.resolve(entry)).href === import.meta.url;
})();

if (invokedDirectly) {
  void main();
}
