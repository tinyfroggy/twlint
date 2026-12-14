import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";

import type { Diagnostic, SkippedRule } from "../types.js";

/**
 * The design-system rules need an async Tailwind compile, but ESLint/Oxlint
 * rules are synchronous. So the plugin delegates those rules to the twlinter
 * CLI once per process (`twlinter --json --all`), then answers each rule from
 * the cached report. Text rules still run in-process.
 *
 * Set `TWLINTER_DELEGATE=0` to disable delegation (the context rules then
 * report nothing in the plugin and are only available via the CLI).
 */

const CONTEXT_RULE_IDS = new Set([
  "suggestCanonicalClasses",
  "cssConflict",
  "usedBlocklistedClass",
  "shorthand-classes",
  "no-unknown-classes",
]);

type DiagnosticsByFile = Map<string, Map<string, Diagnostic[]>>;

type DelegateCache = {
  byFile: DiagnosticsByFile;
  failedRules: Map<string, string>;
};

let cache: DelegateCache | null | undefined;
const warnedRules = new Set<string>();

function relativeToCwd(file: string): string {
  try {
    return path.relative(process.cwd(), file);
  } catch {
    return file;
  }
}

function resolveCliPath(): string | null {
  const candidates = [
    fileURLToPath(new URL("../cli.js", import.meta.url)),
    fileURLToPath(new URL("./cli.js", import.meta.url)),
  ];
  return candidates.find((candidate) => existsSync(candidate)) ?? null;
}

function loadDelegate(): DelegateCache | null {
  if (cache !== undefined) return cache;

  if (process.env.TWLINTER_DELEGATE === "0") {
    cache = null;
    return cache;
  }

  const cliPath = resolveCliPath();
  if (!cliPath) {
    cache = null;
    return cache;
  }

  let stdout: string;
  try {
    stdout = execFileSync(process.execPath, [cliPath, "--json", "--all"], {
      cwd: process.cwd(),
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024,
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch (error) {
    // The CLI exits non-zero when it reports findings; its JSON still lands on
    // stdout, so read it from the error rather than giving up.
    const execError = error as { stdout?: string; stderr?: string; message?: string };
    const captured = execError.stdout;
    if (typeof captured !== "string" || captured.trim() === "") {
      const detail = execError.stderr?.trim() || execError.message || "unknown error";
      process.stderr.write(`twlinter: delegated CLI failed: ${detail}\n`);
      cache = null;
      return cache;
    }
    stdout = captured;
  }

  try {
    const payload = JSON.parse(stdout) as {
      diagnostics?: Diagnostic[];
      rules?: { skipped?: SkippedRule[] };
    };
    const byFile: DiagnosticsByFile = new Map();
    const failedRules = new Map<string, string>();

    for (const skipped of payload.rules?.skipped ?? []) {
      if (skipped.reason.startsWith("rule threw:")) {
        failedRules.set(skipped.id, skipped.reason);
      }
    }

    for (const diagnostic of payload.diagnostics ?? []) {
      if (!CONTEXT_RULE_IDS.has(diagnostic.rule)) continue;
      let rules = byFile.get(diagnostic.file);
      if (!rules) {
        rules = new Map();
        byFile.set(diagnostic.file, rules);
      }
      const list = rules.get(diagnostic.rule) ?? [];
      list.push(diagnostic);
      rules.set(diagnostic.rule, list);
    }

    cache = { byFile, failedRules };
  } catch {
    cache = null;
  }

  return cache;
}

/** Diagnostics for one rule and file, or an empty list when unavailable. */
export function getDelegatedDiagnostics(file: string, ruleId: string): Diagnostic[] {
  const loaded = loadDelegate();
  if (!loaded) return [];

  const failure = loaded.failedRules.get(ruleId);
  if (failure && !warnedRules.has(ruleId)) {
    warnedRules.add(ruleId);
    process.stderr.write(`twlinter: rule "${ruleId}" failed (${failure})\n`);
  }

  return loaded.byFile.get(relativeToCwd(file))?.get(ruleId) ?? [];
}

/** Force the delegate to load (used by tests). */
export function resetDelegateForTesting(): void {
  cache = undefined;
  warnedRules.clear();
}
