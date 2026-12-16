#!/usr/bin/env node

import { createRequire } from "node:module";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { lintProject } from "./core/lint-project.js";
import { listRules, runDoctor } from "./core/doctor.js";
import { renderPretty } from "./reporters/pretty.js";
import { renderJson } from "./reporters/json.js";
import { renderGithub } from "./reporters/github.js";
import { renderDiff } from "./reporters/diff.js";
import { renderDoctor, renderRules } from "./reporters/doctor.js";
import { loadConfig } from "./rules/load-config.js";
import { configWarnings, resolveConfig } from "./rules/config.js";

import type { Diagnostic, LintResult } from "./types.js";

const require = createRequire(import.meta.url);
const { version } = require("../package.json") as { version: string };

const HELP = `Usage: twlinter [.] [options]

Scan the current project for Tailwind CSS issues.

Options:
  --fix                 Apply fixes for problems that can be fixed
  --dry-run, --diff     Show the fixes without writing any file
  --json                Print the report as JSON (same as --format json)
  --format <fmt>        Output format: pretty (default), json, or github
  --quiet               Only report errors, hiding warnings
  --max-warnings <n>    Fail when more than n warnings are reported (-1 to allow any)
  --doctor              Report the detected project and which rules can run
  --rules               List every rule with its capability and default severity
  --explain             After a scan, list rules that ran, were off, or were skipped
  --config <path>       Use a specific config file
  --no-config           Ignore any config file and use rule defaults
  --all                 Run every rule, ignoring the config (used by the plugin)
  -h, --help            Show this help
  -v, --version         Show the version`;

export type OutputFormat = "pretty" | "json" | "github";

export type CliOptions = {
  fix: boolean;
  dryRun: boolean;
  quiet: boolean;
  maxWarnings?: number;
  format: OutputFormat;
  doctor: boolean;
  rules: boolean;
  explain: boolean;
  all: boolean;
  noConfig: boolean;
  configPath?: string;
};

export function parseArgs(args: string[]): CliOptions | "help" | "version" {
  const options: CliOptions = {
    fix: false,
    dryRun: false,
    quiet: false,
    format: "pretty",
    doctor: false,
    rules: false,
    explain: false,
    all: false,
    noConfig: false,
  };

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];

    switch (arg) {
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
      case "--format":
      case "--max-warnings": {
        const value = args[++i];
        if (!value) throw new Error(`${arg} requires a value.\n\n${HELP}`);
        if (arg === "--format") {
          if (value !== "pretty" && value !== "json" && value !== "github") {
            throw new Error(`Unknown format: ${value}. Use pretty, json, or github.\n\n${HELP}`);
          }
          options.format = value;
        } else {
          const parsed = Number(value);
          if (!Number.isInteger(parsed) || parsed < -1) {
            throw new Error(`--max-warnings expects a whole number of -1 or more.\n\n${HELP}`);
          }
          options.maxWarnings = parsed;
        }
        break;
      }
      case "--doctor":
        options.doctor = true;
        break;
      case "--rules":
        options.rules = true;
        break;
      case "--explain":
        options.explain = true;
        break;
      case "--all":
        options.all = true;
        break;
      case "--no-config":
        options.noConfig = true;
        break;
      case "--config": {
        const value = args[++i];
        if (!value) throw new Error(`--config requires a path.\n\n${HELP}`);
        options.configPath = value;
        break;
      }
      case "--help":
      case "-h":
        return "help";
      case "--version":
      case "-v":
        return "version";
      default:
        throw new Error(`Unknown option: ${arg}\n\n${HELP}`);
    }
  }

  if (options.fix && options.dryRun) {
    throw new Error(`Use either --fix or --dry-run, not both.\n\n${HELP}`);
  }

  return options;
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

/**
 * Exit code for a run. Counts every diagnostic, including warnings hidden by
 * `--quiet`: hiding output must not change whether the run fails.
 */
export function exitCodeForResult(result: LintResult, maxWarnings?: number): number {
  return exitCodeFor(result.diagnostics, maxWarnings);
}

export async function run(args: string[]): Promise<number> {
  const parsed = parseArgs(args);

  if (parsed === "help") {
    console.log(HELP);
    return 0;
  }

  if (parsed === "version") {
    console.log(version);
    return 0;
  }

  const rootDir = process.cwd();
  const loaded =
    parsed.all || parsed.noConfig
      ? { config: null, path: null }
      : loadConfig(rootDir, parsed.configPath);
  const config = loaded.config;

  if (config) {
    for (const warning of configWarnings(resolveConfig(config))) {
      console.error(`twlinter: ${warning}`);
    }
  }

  if (parsed.rules) {
    console.log(renderRules(listRules(config)));
    return 0;
  }

  if (parsed.doctor) {
    const report = await runDoctor(rootDir, config);
    console.log(parsed.format === "json" ? JSON.stringify(report, null, 2) : renderDoctor(report));
    return 0;
  }

  const result = await lintProject({
    fix: parsed.fix,
    dryRun: parsed.dryRun,
    config: config ?? undefined,
  });
  const diagnostics = visibleDiagnostics(result, parsed.quiet);

  if (parsed.dryRun) {
    if (parsed.format === "json") {
      console.log(renderJson({ ...result, diagnostics }));
    } else {
      const diff = renderDiff(result.changes ?? []);
      if (diff) console.log(diff);
      if (result.changes && result.changes.length > 0) {
        console.log(
          `\n${result.changes.length} file(s) would be changed. Re-run with --fix to write them.`,
        );
      }
      console.log(renderPretty({ ...result, diagnostics }));
    }
  } else if (parsed.format === "github") {
    console.log(renderGithub({ ...result, diagnostics }));
  } else if (parsed.format === "json") {
    console.log(renderJson({ ...result, diagnostics }));
  } else {
    console.log(renderPretty({ ...result, diagnostics }));
  }

  if (parsed.explain) {
    console.error(renderExplain(result, config));
  }

  return exitCodeForResult(result, parsed.maxWarnings);
}

function renderExplain(
  result: LintResult,
  config: ReturnType<typeof loadConfig>["config"],
): string {
  const ran = new Set(result.ranRules);
  const skipped = new Map(result.skippedRules.map((rule) => [rule.id, rule]));
  const lines: string[] = ["Rule report:"];

  for (const rule of listRules(config)) {
    if (skipped.has(rule.id) && ran.has(rule.id)) {
      lines.push(`  partial ${rule.id} — ${skipped.get(rule.id)!.reason}`);
    } else if (skipped.has(rule.id)) {
      lines.push(`  skipped ${rule.id} — ${skipped.get(rule.id)!.reason}`);
    } else if (ran.has(rule.id)) {
      lines.push(`  ran     ${rule.id}`);
    } else if (rule.status === "off") {
      lines.push(`  off     ${rule.id}`);
    } else {
      lines.push(`  idle    ${rule.id} — no findings`);
    }
  }

  return lines.join("\n");
}

const invokedDirectly =
  process.argv[1] !== undefined &&
  pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;

if (invokedDirectly) {
  run(process.argv.slice(2))
    .then((code) => {
      process.exitCode = code;
    })
    .catch((error: unknown) => {
      console.error(error instanceof Error ? error.message : error);
      process.exitCode = 1;
    });
}
