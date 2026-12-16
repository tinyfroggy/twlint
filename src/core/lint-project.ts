import { lstat, readdir, readFile, stat } from "node:fs/promises";
import { existsSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createRequire } from "node:module";
import { performance } from "node:perf_hooks";
import { Worker } from "node:worker_threads";
import os from "node:os";
import path from "node:path";

import {
  applyFixChanges,
  computeFixes,
  hashContent,
  type ExtendedFixChange,
} from "./apply-fixes.js";
import { errorMessage, TwlinterError } from "./errors.js";
import { mightContainTailwindClasses } from "../discovery/file-relevance.js";
import { findFiles } from "../discovery/glob.js";
import { loadGitignoreLayer } from "../discovery/gitignore.js";
import {
  resolveInstalledTailwind,
  resolveTailwindProject,
} from "../discovery/resolve-tailwind-project.js";
import { resolveProjectInputFiles } from "../discovery/resolve-inputs.js";
import { configForFile, configWarnings, resolveConfig } from "../rules/config.js";
import { loadConfig } from "../rules/load-config.js";
import {
  cssCandidatesUnchanged,
  dependenciesUnchanged,
  hashCacheKey,
  loadDiskCache,
  relativeCacheKey,
  saveDiskCache,
  statDependencies,
  type CachedDependency,
  type CachedFileEntry,
  type DiskCache,
} from "./cache.js";
import { listChangedFiles, listStagedFiles } from "./git.js";
import { RULE_BY_ID, RULE_IDS } from "../rules/catalog.js";
import {
  DEFAULT_CSS_ENTRY_PATTERNS,
  DEFAULT_IGNORED_PATH_SEGMENTS,
  DEFAULT_IGNORE_PATTERNS,
  MAX_FILE_SIZE_BYTES,
} from "../constants.js";
import { cleanupOrphanTempFiles } from "./apply-fixes.js";
import {
  applyBaseline,
  baselineEntriesFor,
  fingerprintDiagnostics,
  loadBaseline,
  writeBaseline,
} from "./baseline.js";
import { findUnknownSuppressionRules } from "./suppressions.js";

import type { TailwindProject } from "../discovery/resolve-tailwind-project.js";
import type { ValidationState } from "../adapters/tailwind-language-service.js";
import type {
  AppliedFix,
  CandidateInput,
  Diagnostic,
  FailedRule,
  LintResult,
  SkippedFile,
  SkippedRule,
  CacheStats,
} from "../types.js";
import type { TwlinterConfig } from "../rules/config.js";
import type { CustomRuleExtension } from "../rules/extension.js";
import { RESULT_SCHEMA_VERSION } from "../types.js";

const require = createRequire(import.meta.url);
const { version: TOOL_VERSION } = require("../../package.json") as { version: string };

let validationApiPromise:
  | Promise<typeof import("../adapters/tailwind-language-service.js")>
  | undefined;
function loadValidationApi() {
  validationApiPromise ??= import("../adapters/tailwind-language-service.js");
  return validationApiPromise;
}

export type LintOptions = {
  /** Project root. All relative paths resolve against this, never process.cwd(). */
  rootDir?: string;
  /** Apply machine-applicable fixes and re-scan to a fixpoint. */
  fix?: boolean;
  /** Compute fixes and report them without writing to disk. */
  dryRun?: boolean;
  /** Rule configuration (on/off, severity, options). */
  config?: TwlinterConfig | null;
  /** Explicit config file path (used when `config` is undefined). */
  configPath?: string;
  /** Ignore project config files. */
  noConfig?: boolean;
  /** Explicit file paths/globs relative to rootDir (e.g. --files / stdin). */
  files?: string[];
  /** Scan files changed in git (working tree + untracked). */
  changed?: boolean;
  /** Scan staged files. */
  staged?: boolean;
  /** Additional ignore globs (merged with config/defaults). */
  ignore?: string[];
  /** Worker override; 1 forces in-process validation. */
  workers?: number;
  /** Persistent incremental cache (off by default in the programmatic API). */
  cache?: boolean;
  /** Override cache directory. */
  cacheDir?: string;
  /** Maximum fix passes before reporting non-convergence. */
  maxPasses?: number;
  /** Allow overwriting read-only files. */
  force?: boolean;
  /** Omit elapsedMilliseconds for deterministic output. */
  deterministic?: boolean;
  /** Cancel work cooperatively. */
  signal?: AbortSignal;
  /** Clean orphan .twlinter-*.tmp files before scanning/fixing. */
  cleanupTemp?: boolean;
  /** Baseline file path (defaults to root/twlinter-baseline.json when present). */
  baselinePath?: string;
  /** Write all current findings into the baseline and suppress them. */
  suppressAll?: boolean;
  /** Remove stale baseline entries after scanning. */
  pruneBaseline?: boolean;
  /** Include baselined findings in diagnostics and exit behavior. */
  includeBaselined?: boolean;
  /** Skip loading a baseline file even if one exists. */
  noBaseline?: boolean;
  /** Additional programmatic rules (trusted local code). */
  customRules?: CustomRuleExtension[];
  /** Loader warnings supplied by an embedding CLI. */
  initialWarnings?: string[];
  /** Include the relative file list in the result (used by plugin delegation). */
  includeFileList?: boolean;
};

type FileValidationResult = {
  file: string;
  diagnostics: Diagnostic[];
  ran: string[];
  skipped: SkippedRule[];
  failedRules?: FailedRule[];
  suppressedCount?: number;
  error?: string;
};

type ScanResult = {
  diagnostics: Diagnostic[];
  ran: string[];
  skipped: SkippedRule[];
  failedRules: FailedRule[];
  suppressedCount: number;
  errors: Array<{ file: string; message: string }>;
  byFile: Map<string, FileValidationResult>;
};

type CollectResult = {
  candidates: CandidateInput[];
  skippedFiles: SkippedFile[];
  entriesMeta: Map<string, { size: number; mtimeMs: number; relevant: boolean; reason?: string }>;
  abnormalSkips: string[];
};

type StateCacheEntry = {
  project: TailwindProject;
  validation: ValidationState;
  dependencies: CachedDependency[];
};

const stateCache = new Map<string, StateCacheEntry>();

export async function lintProject(options: LintOptions = {}): Promise<LintResult> {
  const startedAt = performance.now();
  const rootDir = path.resolve(options.rootDir ?? process.cwd());
  const toolVersion = TOOL_VERSION;
  const errors: string[] = [];
  const warnings: string[] = [...(options.initialWarnings ?? [])];
  const skippedFiles: SkippedFile[] = [];
  const appliedFixes: AppliedFix[] = [];
  let configPath: string | null = options.configPath
    ? path.resolve(rootDir, options.configPath)
    : null;

  // --- Configuration -------------------------------------------------------
  let config: TwlinterConfig | null | undefined = options.config;
  if (config === undefined) {
    if (options.noConfig) {
      config = null;
    } else {
      try {
        const loaded = loadConfig(rootDir, options.configPath);
        config = loaded.config;
        configPath = loaded.path;
        for (const warning of loaded.warnings ?? []) warnings.push(warning);
      } catch (error) {
        throw new TwlinterError("CONFIG", errorMessage(error), { cause: error });
      }
    }
  }
  const resolved = resolveConfig(config);
  const customRuleIds = new Set(
    (options.customRules ?? [])
      .filter((rule) => !RULE_BY_ID.has(rule.meta.id))
      .map((rule) => rule.meta.id),
  );
  const customRulesPresent = customRuleIds.size > 0;
  const enabledRuleIds = resolved.enabled.map((rule) => rule.meta.id);
  const isCustomConfigIssue = (message: string) =>
    [...customRuleIds].some((id) => message.includes(`"${id}"`));
  const configIssues = configWarnings(resolved).filter((warning) => !isCustomConfigIssue(warning));
  for (const warning of configIssues) warnings.push(warning);
  const rawWarnings = resolved.warnings.filter((warning) => !isCustomConfigIssue(warning));
  const rawErrors = resolved.errors.filter((error) => !isCustomConfigIssue(error));
  if (rawWarnings.length > 0 || rawErrors.length > 0) {
    for (const warning of rawWarnings) errors.push(`config: ${warning}`);
    for (const error of rawErrors) errors.push(`config: ${error}`);
  }
  const configForCache = config ?? null;

  if (options.signal?.aborted) {
    return resultFor({
      rootDir,
      toolVersion,
      startedAt,
      status: "error",
      matchedFiles: 0,
      scannedFiles: 0,
      diagnostics: [],
      ranRules: [],
      skippedRules: [],
      errors: ["aborted"],
      deterministic: options.deterministic,
    });
  }

  // --- Match files ---------------------------------------------------------
  let entries: string[];
  let inputFiles = options.files;
  if (options.staged) {
    inputFiles = listStagedFiles(rootDir);
  } else if (options.changed) {
    inputFiles = listChangedFiles(rootDir);
  }

  const discoveryWarnings: string[] = [];
  const effectiveIgnore = [...(config?.ignore ?? []), ...(options.ignore ?? [])];
  if (inputFiles !== undefined) {
    entries = await resolveExplicitFileList(inputFiles, rootDir, config, options.ignore);
  } else {
    entries = await resolveProjectInputFiles(config?.files, effectiveIgnore, {
      rootDir,
      extensions: config?.extensions,
      warnings: discoveryWarnings,
    });
  }
  for (const warning of discoveryWarnings) warnings.push(warning);

  const matchedFiles = entries.length;
  const cacheRequested =
    !customRulesPresent &&
    !options.fix &&
    !options.dryRun &&
    (options.cache === false ? false : options.cache === true || options.cacheDir !== undefined);
  let cssCandidates = config?.cssEntry
    ? []
    : entries.filter((file) => path.extname(file).toLowerCase() === ".css");
  let explicitCssDirs: CachedDependency[] | undefined;
  let cssDirs: CachedDependency[] | undefined;
  const needsCssDiscovery =
    !config?.cssEntry &&
    (inputFiles !== undefined ||
      config?.files !== undefined ||
      (options.ignore?.length ?? 0) > 0 ||
      (config?.ignore?.length ?? 0) > 0);

  if (options.cleanupTemp || options.fix) {
    const dirs = new Set<string>();
    for (const file of entries.slice(0, 2000)) dirs.add(path.dirname(file));
    if (dirs.size > 0) await cleanupOrphanTempFiles(dirs).catch(() => {});
  }

  if (matchedFiles === 0) {
    return resultFor({
      rootDir,
      toolVersion,
      startedAt,
      status: errors.length > 0 ? "error" : "empty",
      matchedFiles: 0,
      scannedFiles: 0,
      diagnostics: [],
      ranRules: [],
      skippedRules: [],
      warnings: [...warnings, "No files matched the scan patterns."],
      errors,
      deterministic: options.deterministic,
    });
  }

  // --- Persistent incremental cache ---------------------------------------
  const cacheEnabled = cacheRequested;
  const configHash = hashCacheKey(toolVersion, configForCache);
  const cacheStats: CacheStats = { enabled: cacheEnabled, hits: 0, misses: 0, invalidated: 0 };
  let diskCache: DiskCache | null = null;
  let cachedEntries = new Map<string, CachedFileEntry>();
  let cachedProject: TailwindProject | null = null;
  let cachedDependencies: CachedDependency[] = [];

  if (cacheEnabled) {
    diskCache = await loadDiskCache(rootDir, options.cacheDir);
    if (diskCache) {
      const baseMatches =
        diskCache.toolVersion === toolVersion && diskCache.configHash === configHash;
      let cssStateMatches = true;
      if (baseMatches && needsCssDiscovery) {
        if (
          diskCache.cssDirs &&
          diskCache.cssFiles &&
          (await dependenciesUnchanged(diskCache.cssDirs)) &&
          (await dependenciesUnchanged(diskCache.cssFiles))
        ) {
          cssCandidates = diskCache.cssFiles.map((dependency) => dependency.path);
          explicitCssDirs = diskCache.cssDirs;
        } else {
          cssStateMatches = false;
        }
      } else if (baseMatches) {
        cssStateMatches = await cssCandidatesUnchanged(diskCache.cssFiles, cssCandidates);
      }
      if (!baseMatches) {
        cacheStats.invalidated = Object.keys(diskCache.files).length;
      } else if (!(await dependenciesUnchanged(diskCache.dependencies)) || !cssStateMatches) {
        cacheStats.invalidated = Object.keys(diskCache.files).length;
      } else {
        cachedProject = (diskCache.project as TailwindProject | undefined) ?? null;
        cachedDependencies = diskCache.dependencies;
        cachedEntries = new Map(Object.entries(diskCache.files));
      }
    }
  }

  const filesToProcess: string[] = [];
  const cacheHitFiles: string[] = [];
  if (cacheEnabled && cachedEntries.size > 0) {
    for (const file of entries) {
      const rel = relativeCacheKey(rootDir, file);
      const entry = cachedEntries.get(rel);
      if (!entry) {
        filesToProcess.push(file);
        cacheStats.misses++;
        continue;
      }
      try {
        const info = await stat(file);
        if (info.size === entry.size && info.mtimeMs === entry.mtimeMs) {
          cacheHitFiles.push(file);
          cacheStats.hits++;
          continue;
        }
      } catch {
        // Fall through to normal skip handling.
      }
      filesToProcess.push(file);
      cacheStats.misses++;
    }
  } else {
    filesToProcess.push(...entries);
    if (cacheEnabled) cacheStats.misses += entries.length;
  }

  // Build cached results for hits.
  const collected: CollectResult = {
    candidates: [],
    skippedFiles: [],
    entriesMeta: new Map(),
    abnormalSkips: [],
  };
  const cachedResults = new Map<string, FileValidationResult>();

  for (const file of cacheHitFiles) {
    const rel = relativeCacheKey(rootDir, file);
    const entry = cachedEntries.get(rel)!;
    if (entry.relevant === false) {
      collected.skippedFiles.push({ file: rel, reason: "not-relevant" });
      collected.entriesMeta.set(rel, {
        size: entry.size,
        mtimeMs: entry.mtimeMs,
        relevant: false,
        reason: entry.skippedReason ?? "not-relevant",
      });
      continue;
    }
    for (const warning of entry.warnings ?? []) {
      if (!warnings.includes(warning)) warnings.push(warning);
    }
    collected.entriesMeta.set(rel, {
      size: entry.size,
      mtimeMs: entry.mtimeMs,
      relevant: true,
    });
    cachedResults.set(path.resolve(file), {
      file: path.resolve(file),
      diagnostics: entry.diagnostics,
      ran: entry.ranRules,
      skipped: entry.skippedRules,
      ...(entry.failedRules ? { failedRules: entry.failedRules } : {}),
      ...(entry.suppressedCount !== undefined ? { suppressedCount: entry.suppressedCount } : {}),
    });
  }

  const suppressionWarnings = new Map<string, string[]>();
  if (filesToProcess.length > 0) {
    const fresh = await collectCandidateInputs(
      filesToProcess,
      rootDir,
      enabledRuleIds,
      customRulesPresent,
    );
    collected.candidates = fresh.candidates;
    const knownSuppressionRules = [...RULE_IDS, ...customRuleIds];
    for (const candidate of fresh.candidates) {
      const rel = relativePath(rootDir, candidate.file);
      const fileWarnings: string[] = [];
      for (const unknown of findUnknownSuppressionRules(candidate.text, knownSuppressionRules)) {
        const warning = `Unknown rule "${unknown.rule}" in twlint suppression comment at ${rel}:${unknown.line}.`;
        fileWarnings.push(warning);
        if (!warnings.includes(warning)) warnings.push(warning);
      }
      if (fileWarnings.length > 0) suppressionWarnings.set(rel, fileWarnings);
    }
    collected.skippedFiles.push(...fresh.skippedFiles);
    for (const [key, value] of fresh.entriesMeta) collected.entriesMeta.set(key, value);
    collected.abnormalSkips.push(...fresh.abnormalSkips);
  }

  // Combine cached + freshly skipped file records, preserving entry order.
  const finalSkippedFiles = new Map<string, SkippedFile>();
  for (const skipped of [...skippedFiles, ...collected.skippedFiles]) {
    if (skipped.reason === "not-relevant") continue;
    finalSkippedFiles.set(skipped.file, skipped);
  }
  const nonRelevantCount =
    skippedFiles.filter((item) => item.reason === "not-relevant").length +
    collected.skippedFiles.filter((item) => item.reason === "not-relevant").length;

  let scan: ScanResult = scanFromCached(cachedResults, rootDir);
  let validation: ValidationState | undefined;
  let project: TailwindProject | null = cachedProject;
  let executor: ScanExecutor | undefined;

  if (collected.candidates.length > 0) {
    try {
      if (!project) {
        const projectWarnings: string[] = [];
        project = await resolveTailwindProject(rootDir, {
          ...(config?.cssEntry ? { cssEntry: config.cssEntry } : {}),
          warnings: projectWarnings,
          candidates: entries,
        });
        for (const warning of projectWarnings) warnings.push(warning);
      }
      validation = await getValidationState(project);
      for (const warning of validation.warnings ?? []) warnings.push(warning);
      project = validationProject(project);
      executor = new ScanExecutor(
        project,
        validation,
        config ?? undefined,
        rootDir,
        options.workers,
        options.customRules,
      );
      const freshScan = await executor.validate(collected.candidates);
      scan = mergeScans(scan, freshScan, rootDir);
    } catch (error) {
      if (executor) await executor.close().catch(() => {});
      throw error instanceof TwlinterError
        ? error
        : new TwlinterError(errorCodeFor(error), errorMessage(error), { cause: error });
    }
  }

  // --- Baseline (loaded early so --fix/--dry-run skip suppressed findings) ---
  let baselinedCount = 0;
  const baselinePath = options.baselinePath
    ? path.resolve(rootDir, options.baselinePath)
    : path.join(rootDir, "twlinter-baseline.json");
  const baselineEnabled = options.noBaseline !== true;
  const baselineForFilter =
    baselineEnabled && !options.suppressAll ? loadBaseline(baselinePath) : null;

  // --- Fix / dry-run ------------------------------------------------------
  let changes: ExtendedFixChange[] | undefined;
  let pendingChanges: number | undefined;
  let finalDiagnostics = scan.diagnostics;
  const fixErrorMap = new Map<string, string>();
  const fixOutcome = new Map<string, AppliedFix>();
  const blockedFixFiles = new Set<string>();
  const fixOrDryRun = Boolean(options.fix || options.dryRun);

  if (options.fix || options.dryRun) {
    const texts = new Map<string, string>();
    for (const candidate of collected.candidates)
      texts.set(path.resolve(candidate.file), candidate.text);
    const initialTexts = new Map(texts);
    const maxPasses = Math.max(1, Math.min(options.maxPasses ?? 10, 50));
    let currentScan = scan;
    if (baselineForFilter && !options.includeBaselined) {
      const filtered = filterScanWithBaseline(currentScan, baselineForFilter, rootDir);
      currentScan = filtered.scan;
      baselinedCount = filtered.baselinedCount;
    }
    const initialDiagnostics = currentScan.diagnostics;
    let pass = 0;

    // Ensure we have an executor/state to revalidate after edits.
    if (!executor && collected.candidates.length > 0) {
      if (!project) {
        const projectWarnings: string[] = [];
        project = await resolveTailwindProject(rootDir, {
          ...(config?.cssEntry ? { cssEntry: config.cssEntry } : {}),
          warnings: projectWarnings,
          candidates: entries,
        });
        for (const warning of projectWarnings) warnings.push(warning);
      }
      validation = await getValidationState(project);
      executor = new ScanExecutor(
        project,
        validation,
        config ?? undefined,
        rootDir,
        options.workers,
        options.customRules,
      );
    }

    while (pass < maxPasses) {
      pass++;
      if (options.signal?.aborted) {
        fixErrorMap.set("aborted", "fix aborted");
        break;
      }
      const eligibleDiagnostics =
        blockedFixFiles.size === 0
          ? currentScan.diagnostics
          : currentScan.diagnostics.filter(
              (diagnostic) => !blockedFixFiles.has(path.resolve(rootDir, diagnostic.file)),
            );
      const passChanges = await computeFixes(eligibleDiagnostics, { rootDir, texts });
      if (passChanges.length === 0) break;

      if (options.dryRun) {
        for (const change of passChanges) {
          const abs = path.resolve(change.file);
          texts.set(abs, change.result);
          const candidate = collected.candidates.find((item) => path.resolve(item.file) === abs);
          if (candidate) candidate.text = change.result;
        }
        const changedCandidates = collected.candidates.filter((item) =>
          passChanges.some((change) => path.resolve(change.file) === path.resolve(item.file)),
        );
        if (changedCandidates.length === 0) break;
        let next = await executor!.validate(changedCandidates);
        if (baselineForFilter && !options.includeBaselined) {
          next = filterScanWithBaseline(next, baselineForFilter, rootDir).scan;
        }
        currentScan = mergeScans(currentScan, next, rootDir);
      } else {
        const results = await applyFixChanges(passChanges, {
          rootDir,
          verify: true,
          force: options.force,
          signal: options.signal,
        });
        const retryFiles = new Set<string>();
        const changedCandidates: CandidateInput[] = [];
        for (const result of results) {
          if (result.status === "applied") {
            const change = passChanges.find(
              (item) => path.resolve(item.file) === path.resolve(result.file),
            );
            if (!change) continue;
            const abs = path.resolve(result.file);
            fixOutcome.set(abs, { file: abs, status: "applied" });
            texts.set(abs, change.result);
            const candidate = collected.candidates.find((item) => path.resolve(item.file) === abs);
            if (candidate) {
              candidate.text = change.result;
              changedCandidates.push(candidate);
            }
          } else if (result.status === "failed") {
            if (result.message?.includes("changed since")) {
              retryFiles.add(path.resolve(result.file));
            } else {
              const abs = path.resolve(result.file);
              blockedFixFiles.add(abs);
              fixOutcome.set(abs, {
                file: abs,
                status: "failed",
                message: result.message ?? "write failed",
              });
              fixErrorMap.set(
                abs,
                `${relativePath(rootDir, result.file)}: ${result.message ?? "write failed"}`,
              );
            }
          } else if (
            result.status === "skipped" &&
            result.message &&
            result.message !== "already up to date"
          ) {
            const abs = path.resolve(result.file);
            blockedFixFiles.add(abs);
            fixOutcome.set(abs, {
              file: abs,
              status: "skipped",
              message: result.message,
            });
            fixErrorMap.set(abs, `${relativePath(rootDir, result.file)}: ${result.message}`);
          }
        }
        for (const file of retryFiles) {
          try {
            const current = await readFile(file, "utf8");
            texts.set(file, current);
            const candidate = collected.candidates.find((item) => path.resolve(item.file) === file);
            if (candidate) {
              candidate.text = current;
              changedCandidates.push(candidate);
            }
          } catch (error) {
            const abs = path.resolve(file);
            blockedFixFiles.add(abs);
            fixOutcome.set(abs, {
              file: abs,
              status: "failed",
              message: errorMessage(error),
            });
            fixErrorMap.set(abs, `${relativePath(rootDir, file)}: ${errorMessage(error)}`);
          }
        }
        if (changedCandidates.length === 0) break;
        let next = await executor!.validate(changedCandidates);
        if (baselineForFilter && !options.includeBaselined) {
          next = filterScanWithBaseline(next, baselineForFilter, rootDir).scan;
        }
        currentScan = mergeScans(currentScan, next, rootDir);
      }
    }

    if (pass >= maxPasses) {
      const remainingFixables = currentScan.diagnostics.filter((d) => d.fix).length;
      if (remainingFixables > 0) {
        fixErrorMap.set(
          "non-convergence",
          `fix did not converge after ${maxPasses} passes (${remainingFixables} fixable diagnostics remain)`,
        );
      }
    }

    // Normalize per-file fix outcomes (one final entry per file, sorted).
    const finalOutcomes = [...fixOutcome.values()].sort((a, b) =>
      a.file < b.file ? -1 : a.file > b.file ? 1 : 0,
    );
    appliedFixes.splice(0, appliedFixes.length, ...finalOutcomes);
    // Build cumulative changes relative to the original scan.
    const cumulative: ExtendedFixChange[] = [];
    for (const [abs, original] of initialTexts) {
      const final = texts.get(abs);
      if (final === undefined || final === original) continue;
      const edits = await computeFixes(
        initialDiagnostics.filter((diag) => path.resolve(rootDir, diag.file) === abs),
        { rootDir, texts: new Map([[abs, original]]) },
      );
      for (const change of edits) cumulative.push({ ...change, result: final });
    }
    changes = cumulative;
    pendingChanges = options.dryRun ? cumulative.length : 0;
    finalDiagnostics = options.dryRun ? initialDiagnostics : currentScan.diagnostics;
    scan = currentScan;
  }

  if (executor) await executor.close().catch(() => {});

  // --- Baseline lifecycle (apply existing baseline, or write/prune it) ---
  if (baselineEnabled) {
    if (options.suppressAll) {
      if (!options.dryRun) {
        const entries = baselineEntriesFor(finalDiagnostics, rootDir);
        writeBaseline(baselinePath, entries);
        warnings.push(
          `Wrote ${entries.length} baseline entr${entries.length === 1 ? "y" : "ies"} to ${relativePath(rootDir, baselinePath)}.`,
        );
      }
      if (!options.includeBaselined) {
        baselinedCount = Math.max(baselinedCount, finalDiagnostics.length);
        finalDiagnostics = [];
      }
    } else if (baselineForFilter) {
      if (options.pruneBaseline && !options.dryRun && !fixOrDryRun) {
        const currentKeys = new Set(
          baselineEntriesFor(finalDiagnostics, rootDir).map(
            (entry) => `${entry.file}\0${entry.rule}\0${entry.fingerprint}`,
          ),
        );
        const pruned = baselineForFilter.entries.filter((entry) =>
          currentKeys.has(`${entry.file}\0${entry.rule}\0${entry.fingerprint}`),
        );
        writeBaseline(baselinePath, pruned);
        warnings.push(
          `Pruned baseline to ${pruned.length} entr${pruned.length === 1 ? "y" : "ies"} at ${relativePath(rootDir, baselinePath)}.`,
        );
      }
      if (!options.includeBaselined && !fixOrDryRun) {
        const applied = applyBaseline(finalDiagnostics, rootDir, baselineForFilter);
        finalDiagnostics = applied.diagnostics;
        baselinedCount += applied.baselinedCount;
      }
    }
  }

  // --- Cache save ---------------------------------------------------------
  if (cacheEnabled && filesToProcess.length > 0) {
    try {
      const files: Record<string, CachedFileEntry> = {};
      // Preserve cached entries that were hits and still belong to this scan.
      for (const file of cacheHitFiles) {
        const rel = relativeCacheKey(rootDir, file);
        const entry = cachedEntries.get(rel);
        if (entry) files[rel] = entry;
      }
      for (const candidate of collected.candidates) {
        const abs = path.resolve(candidate.file);
        const rel = relativeCacheKey(rootDir, abs);
        const result = scan.byFile.get(abs);
        const meta = collected.entriesMeta.get(rel);
        if (!result || result.error) continue;
        const cachedWarnings = suppressionWarnings.get(rel);
        files[rel] = {
          size: meta?.size ?? Buffer.byteLength(candidate.text),
          mtimeMs: meta?.mtimeMs ?? 0,
          relevant: true,
          ...(cachedWarnings?.length ? { warnings: cachedWarnings } : {}),
          diagnostics: result.diagnostics,
          ranRules: result.ran,
          skippedRules: result.skipped,
          ...(result.failedRules ? { failedRules: result.failedRules } : {}),
          ...(result.suppressedCount !== undefined
            ? { suppressedCount: result.suppressedCount }
            : {}),
        };
      }
      for (const skipped of collected.skippedFiles) {
        if (skipped.reason !== "not-relevant") continue;
        const abs = path.resolve(rootDir, skipped.file);
        const rel = relativeCacheKey(rootDir, abs);
        const meta = collected.entriesMeta.get(rel);
        if (!meta) continue;
        files[rel] = {
          size: meta.size,
          mtimeMs: meta.mtimeMs,
          relevant: false,
          skippedReason: "not-relevant",
          diagnostics: [],
          ranRules: [],
          skippedRules: [],
        };
      }

      let dependencies = cachedDependencies;
      if (validation) {
        const depPaths = new Set<string>(validation.dependencyPaths ?? []);
        if (configPath) depPaths.add(configPath);
        const packageJson = path.join(rootDir, "package.json");
        depPaths.add(packageJson);
        if (project?.version === 3) depPaths.add(path.join(project.tailwindDir, "package.json"));
        const installed = resolveInstalledTailwind(rootDir);
        if (installed) depPaths.add(path.join(installed.directory, "package.json"));
        dependencies = await statDependencies(depPaths);
      }
      if (needsCssDiscovery) {
        if (explicitCssDirs) {
          cssDirs = explicitCssDirs;
        } else {
          cssCandidates = await findFiles(DEFAULT_CSS_ENTRY_PATTERNS, {
            cwd: rootDir,
            dot: false,
            ignore: DEFAULT_IGNORE_PATTERNS,
            loadIgnoreLayer: loadGitignoreLayer,
          });
          cssDirs = await statDependencies(await collectProjectDirectories(rootDir));
        }
      }
      const projectForCache = project ?? cachedProject ?? undefined;
      const cache: DiskCache = {
        schema: 1,
        toolVersion,
        configHash,
        rootDir,
        tailwindVersion: validation?.tailwindVersion ?? diskCache?.tailwindVersion,
        project: projectForCache,
        dependencies,
        cssFiles: await statDependencies(cssCandidates),
        ...(cssDirs ? { cssDirs } : {}),
        files,
      };
      await saveDiskCache(rootDir, cache, options.cacheDir);
    } catch {
      // Best-effort cache write.
    }
  }

  // --- Assemble result ----------------------------------------------------
  const skippedByReason = finalSkippedFiles;
  for (const skipped of skippedByReason.values()) skippedFiles.push(skipped);
  if (nonRelevantCount > 0) {
    // Non-relevant files are recorded compactly so callers can see what was
    // matched without flooding JSON with every asset in a repository.
    for (const file of entries) {
      const rel = relativeCacheKey(rootDir, file);
      const meta = collected.entriesMeta.get(rel);
      if (meta?.relevant === false) {
        skippedFiles.push({ file: rel, reason: "not-relevant" });
      }
    }
  }

  const failedRules = mergeByRuleId(scan.failedRules, rootDir);
  const ranRules = orderByCatalog(scan.ran);
  const skippedRules = orderRules(mergeByRuleId(scan.skipped, rootDir));
  const diagnostics = dedupeAndSort(
    finalDiagnostics,
    options.deterministic === true ? false : true,
  );
  const scannedFiles = collected.candidates.length + cachedResults.size;

  const skippedProblems = skippedFiles.filter(
    (item) =>
      item.reason === "unreadable" ||
      item.reason === "too-large" ||
      item.reason === "invalid-utf8" ||
      item.reason === "not-regular" ||
      item.reason === "error",
  );
  for (const skipped of skippedProblems) {
    warnings.push(
      `Skipped ${skipped.file} (${skipped.reason}${skipped.message ? `: ${skipped.message}` : ""}).`,
    );
  }
  for (const error of scan.errors) {
    const rel = relativePath(rootDir, error.file);
    if (!skippedProblems.some((item) => item.file === rel)) {
      skippedProblems.push({ file: rel, reason: "error", message: error.message });
    }
    errors.push(`${rel}: ${error.message}`);
  }
  for (const failed of failedRules) {
    errors.push(`Rule "${failed.id}" failed: ${failed.message}`);
  }
  for (const fixError of [...fixErrorMap.values()].sort()) errors.push(fixError);

  if (appliedFixes.some((entry) => entry.status === "failed")) {
    errors.push("One or more files could not be fixed.");
  }
  if (skippedProblems.length > 0) {
    for (const skipped of skippedProblems) {
      if (!errors.some((error) => error.startsWith(`${skipped.file}:`))) {
        errors.push(
          `${skipped.file}: ${skipped.reason}${skipped.message ? ` (${skipped.message})` : ""}`,
        );
      }
    }
  }

  let status: LintResult["status"];
  if (errors.length > 0 || failedRules.length > 0 || skippedProblems.length > 0) {
    status = "error";
  } else if (diagnostics.length > 0 || (options.dryRun && (pendingChanges ?? 0) > 0)) {
    const hasError = diagnostics.some((d) => d.severity === "error");
    status = hasError ? "findings" : "warnings";
  } else if (scannedFiles === 0) {
    status = "empty";
    warnings.push(
      `Matched ${matchedFiles} file(s) but scanned 0 (all were filtered as not relevant).`,
    );
  } else {
    status = "clean";
  }

  if ((options.fix || options.dryRun) && changedSinceInitial(changes)) {
    // Keep changes available for diff reporters.
  }

  return resultFor({
    rootDir,
    toolVersion,
    startedAt,
    status,
    matchedFiles,
    scannedFiles,
    diagnostics,
    ranRules,
    skippedRules,
    failedRules,
    skippedFiles,
    warnings,
    errors,
    changes,
    pendingChanges,
    appliedFixes: appliedFixes.length > 0 ? appliedFixes : undefined,
    suppressedCount: scan.suppressedCount,
    baselinedCount: baselinedCount || undefined,
    cache: cacheEnabled ? cacheStats : undefined,
    deterministic: options.deterministic,
    ...(options.includeFileList
      ? { files: entries.map((file) => relativePath(rootDir, file)).sort() }
      : {}),
  });
}

function changedSinceInitial(changes?: ExtendedFixChange[]): boolean {
  return Boolean(changes && changes.length > 0);
}

function resultFor(input: {
  rootDir: string;
  toolVersion: string;
  startedAt: number;
  status: NonNullable<LintResult["status"]>;
  matchedFiles: number;
  scannedFiles: number;
  diagnostics: Diagnostic[];
  ranRules: string[];
  skippedRules: SkippedRule[];
  failedRules?: FailedRule[];
  skippedFiles?: SkippedFile[];
  warnings?: string[];
  errors?: string[];
  changes?: ExtendedFixChange[];
  pendingChanges?: number;
  appliedFixes?: AppliedFix[];
  suppressedCount?: number;
  baselinedCount?: number;
  cache?: CacheStats;
  deterministic?: boolean;
  files?: string[];
}): LintResult {
  const elapsed = performance.now() - input.startedAt;
  return {
    schemaVersion: RESULT_SCHEMA_VERSION,
    toolVersion: input.toolVersion,
    rootDir: input.rootDir,
    status: input.status,
    matchedFiles: input.matchedFiles,
    scannedFiles: input.scannedFiles,
    elapsedMilliseconds: input.deterministic ? 0 : elapsed,
    diagnostics: input.diagnostics,
    skippedRules: input.skippedRules,
    ranRules: input.ranRules,
    ...(input.failedRules?.length ? { failedRules: input.failedRules } : {}),
    ...(input.skippedFiles?.length ? { skippedFiles: input.skippedFiles } : {}),
    ...(input.warnings?.length ? { warnings: input.warnings } : {}),
    ...(input.errors?.length ? { errors: input.errors } : {}),
    ...(input.changes?.length
      ? { changes: input.changes as unknown as LintResult["changes"] }
      : {}),
    ...(input.pendingChanges !== undefined ? { pendingChanges: input.pendingChanges } : {}),
    ...(input.appliedFixes?.length ? { appliedFixes: input.appliedFixes } : {}),
    ...(input.suppressedCount ? { suppressedCount: input.suppressedCount } : {}),
    ...(input.baselinedCount ? { baselinedCount: input.baselinedCount } : {}),
    ...(input.cache && !input.deterministic ? { cache: input.cache } : {}),
    ...(input.deterministic ? { deterministic: true } : {}),
    ...(input.files?.length ? { files: input.files } : {}),
  };
}

const IGNORED_SEGMENTS = new Set(DEFAULT_IGNORED_PATH_SEGMENTS);
function hasIgnoredSegment(rootDir: string, file: string): boolean {
  return path
    .relative(rootDir, path.resolve(rootDir, file))
    .split(path.sep)
    .some((segment) => IGNORED_SEGMENTS.has(segment));
}

async function resolveExplicitFileList(
  files: string[],
  rootDir: string,
  config: TwlinterConfig | null | undefined,
  extraIgnore: string[] = [],
): Promise<string[]> {
  const out = new Set<string>();
  const ignore = [...DEFAULT_IGNORE_PATTERNS, ...(config?.ignore ?? []), ...extraIgnore];
  for (const entry of files) {
    if (!entry) continue;
    if (/[*?{}[\]]/.test(entry)) {
      const matched = await findFiles([entry], {
        cwd: rootDir,
        dot: false,
        ignore,
        loadIgnoreLayer: loadGitignoreLayer,
      });
      for (const file of matched) {
        if (hasIgnoredSegment(rootDir, file)) continue;
        out.add(path.resolve(file));
      }
      continue;
    }
    const absolute = path.resolve(rootDir, entry);
    try {
      const info = await stat(absolute);
      if (info.isDirectory()) {
        const matched = await findFiles(["**/*"], {
          cwd: absolute,
          dot: false,
          ignore,
          loadIgnoreLayer: loadGitignoreLayer,
        });
        for (const file of matched) {
          if (hasIgnoredSegment(rootDir, file)) continue;
          out.add(path.resolve(file));
        }
      } else if (info.isFile()) {
        out.add(absolute);
      } else {
        out.add(absolute);
      }
    } catch {
      // Keep missing explicit files so collection can report them as skipped.
      out.add(absolute);
    }
  }
  return [...out].sort();
}

async function collectCandidateInputs(
  files: string[],
  rootDir: string,
  enabledRules: string[] = [],
  skipRelevance = false,
): Promise<CollectResult> {
  const candidates: CandidateInput[] = [];
  const skippedFiles: SkippedFile[] = [];
  const entriesMeta: CollectResult["entriesMeta"] = new Map();
  const abnormalSkips: string[] = [];

  const results = await mapLimit(files, 16, async (file) => {
    const rel = relativePath(rootDir, file);
    let info;
    try {
      info = await lstat(file);
      if (info.isSymbolicLink()) {
        const target = await stat(file);
        if (target.isFile()) info = target;
      }
    } catch (error) {
      return {
        skipped: { file: rel, reason: "unreadable" as const, message: errorMessage(error) },
        abnormal: file,
      };
    }
    if (!info.isFile()) {
      return { skipped: { file: rel, reason: "not-regular" as const }, abnormal: file };
    }
    if (info.size > MAX_FILE_SIZE_BYTES) {
      return {
        skipped: {
          file: rel,
          reason: "too-large" as const,
          message: `file is ${info.size} bytes (limit ${MAX_FILE_SIZE_BYTES})`,
        },
        abnormal: file,
        meta: { size: info.size, mtimeMs: info.mtimeMs, relevant: true },
      };
    }

    let buffer: Buffer;
    try {
      buffer = await readFile(file);
    } catch (error) {
      return {
        skipped: { file: rel, reason: "unreadable" as const, message: errorMessage(error) },
        abnormal: file,
      };
    }
    if (buffer.includes(0)) {
      return {
        skipped: { file: rel, reason: "invalid-utf8" as const, message: "binary/NUL bytes" },
        abnormal: file,
      };
    }

    let text: string;
    try {
      text = decodeUtf8Strict(buffer);
    } catch {
      return {
        skipped: { file: rel, reason: "invalid-utf8" as const, message: "not valid UTF-8" },
        abnormal: file,
      };
    }

    if (!skipRelevance && !mightContainTailwindClasses(file, text, { rules: enabledRules })) {
      return {
        skipped: { file: rel, reason: "not-relevant" as const },
        meta: { size: info.size, mtimeMs: info.mtimeMs, relevant: false },
      };
    }

    return {
      candidate: { file, text },
      meta: { size: info.size, mtimeMs: info.mtimeMs, relevant: true },
    };
  });

  for (const entry of results) {
    if (entry.skipped) skippedFiles.push(entry.skipped);
    if (entry.abnormal) abnormalSkips.push(entry.abnormal);
    if (entry.candidate) {
      candidates.push(entry.candidate);
      const rel = relativePath(rootDir, entry.candidate.file);
      if (entry.meta) entriesMeta.set(rel, entry.meta);
    } else if (entry.meta) {
      const rel = entry.skipped?.file ?? "";
      if (rel) entriesMeta.set(rel, entry.meta);
    }
  }

  return { candidates, skippedFiles, entriesMeta, abnormalSkips };
}

function decodeUtf8Strict(buffer: Buffer): string {
  const hasBom =
    buffer.length >= 3 && buffer[0] === 0xef && buffer[1] === 0xbb && buffer[2] === 0xbf;
  const body = hasBom ? buffer.subarray(3) : buffer;
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  const text = decoder.decode(body);
  return hasBom ? `\uFEFF${text}` : text;
}

async function mapLimit<T, R>(
  items: T[],
  limit: number,
  mapper: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results: R[] = Array.from({ length: items.length });
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (true) {
      const index = next++;
      if (index >= items.length) return;
      results[index] = await mapper(items[index]!, index);
    }
  });
  await Promise.all(workers);
  return results;
}

function filterScanWithBaseline(
  scan: ScanResult,
  baseline: NonNullable<ReturnType<typeof loadBaseline>>,
  rootDir: string,
): { scan: ScanResult; baselinedCount: number } {
  const byFile = new Map<string, FileValidationResult>();
  let baselinedCount = 0;
  const diagnostics: Diagnostic[] = [];
  for (const [file, result] of scan.byFile) {
    const applied = applyBaseline(result.diagnostics, rootDir, baseline);
    baselinedCount += applied.baselinedCount;
    const next = { ...result, diagnostics: applied.diagnostics };
    byFile.set(file, next);
    diagnostics.push(...applied.diagnostics);
  }
  return {
    scan: { ...scan, byFile, diagnostics },
    baselinedCount,
  };
}

function scanFromCached(cached: Map<string, FileValidationResult>, _rootDir: string): ScanResult {
  const scan: ScanResult = {
    diagnostics: [],
    ran: [],
    skipped: [],
    failedRules: [],
    suppressedCount: 0,
    errors: [],
    byFile: new Map(),
  };
  for (const [file, result] of cached) {
    scan.byFile.set(file, result);
    scan.diagnostics.push(...result.diagnostics);
    scan.ran.push(...result.ran);
    scan.skipped.push(...result.skipped);
    scan.failedRules.push(...(result.failedRules ?? []));
    scan.suppressedCount += result.suppressedCount ?? 0;
    if (result.error) scan.errors.push({ file, message: result.error });
  }
  return scan;
}

function mergeScans(current: ScanResult, next: ScanResult, _rootDir: string): ScanResult {
  // Merge per-file results: `next` replaces entries for the files it validated.
  const byFile = new Map(current.byFile);
  for (const [file, result] of next.byFile) byFile.set(file, result);

  const diagnostics: Diagnostic[] = [];
  const ran = new Set<string>();
  const skipped = new Map<string, SkippedRule>();
  const failed = new Map<string, FailedRule>();
  const errors: Array<{ file: string; message: string }> = [];
  let suppressedCount = 0;

  for (const [file, result] of byFile) {
    diagnostics.push(...result.diagnostics);
    for (const id of result.ran) ran.add(id);
    for (const rule of result.skipped) if (!skipped.has(rule.id)) skipped.set(rule.id, rule);
    for (const rule of result.failedRules ?? [])
      if (!failed.has(rule.id)) failed.set(rule.id, rule);
    suppressedCount += result.suppressedCount ?? 0;
    if (result.error) errors.push({ file, message: result.error });
  }
  for (const error of next.errors) {
    if (!errors.some((item) => item.file === error.file)) errors.push(error);
  }

  return {
    diagnostics,
    ran: [...ran],
    skipped: [...skipped.values()],
    failedRules: [...failed.values()],
    suppressedCount,
    errors,
    byFile,
  };
}

export function chooseWorkerCount(
  candidateCount: number,
  totalBytes: number,
  cpus = os.availableParallelism?.() ?? os.cpus().length,
  requested?: number,
): number {
  if (candidateCount <= 1) return 1;
  if (requested !== undefined && requested > 0) {
    return Math.max(1, Math.min(requested, 16, cpus, candidateCount));
  }
  // Small/medium scans run in-process: spawning workers duplicates the whole
  // Tailwind design system (~80 MB) plus lazy canonicalization caches and adds
  // seconds of CPU warmup for little or no wall-clock gain.
  if (candidateCount < 512 && totalBytes < 8 * 1024 * 1024) return 1;
  const byWork = Math.ceil(candidateCount / 256);
  return Math.max(1, Math.min(4, cpus, byWork, candidateCount));
}

class ScanExecutor {
  private workers: Worker[] = [];
  private workerReady: Promise<void>[] = [];
  private nextWorker = 0;
  private closed = false;

  constructor(
    private readonly project: TailwindProject,
    private readonly validation: ValidationState,
    private readonly config: TwlinterConfig | undefined,
    private readonly rootDir: string,
    private readonly requestedWorkers?: number,
    private readonly customRules?: CustomRuleExtension[],
  ) {}

  async validate(candidates: CandidateInput[]): Promise<ScanResult> {
    if (candidates.length === 0) {
      return {
        diagnostics: [],
        ran: [],
        skipped: [],
        failedRules: [],
        suppressedCount: 0,
        errors: [],
        byFile: new Map(),
      };
    }
    const totalBytes = candidates.reduce((sum, item) => sum + Buffer.byteLength(item.text), 0);
    const workersNeeded =
      this.customRules && this.customRules.length > 0
        ? 1
        : chooseWorkerCount(
            candidates.length,
            totalBytes,
            os.availableParallelism?.() ?? os.cpus().length,
            this.requestedWorkers,
          );
    if (workersNeeded <= 1) {
      return this.validateInProcess(candidates);
    }
    return this.validateWithWorkers(candidates, workersNeeded);
  }

  private async validateInProcess(candidates: CandidateInput[]): Promise<ScanResult> {
    const scan: ScanResult = {
      diagnostics: [],
      ran: [],
      skipped: [],
      failedRules: [],
      suppressedCount: 0,
      errors: [],
      byFile: new Map(),
    };
    const { state, designSystem, dependencyPaths, theme } = this.validation;
    const { validateCandidateWithResult } = await loadValidationApi();

    for (const candidate of candidates) {
      try {
        const result = await validateCandidateWithResult(
          state,
          designSystem,
          candidate,
          dependencyPaths,
          theme,
          configForFile(this.config, candidate.file, this.rootDir),
          this.rootDir,
          this.validation.stylesheets,
          this.customRules,
        );
        const fileResult: FileValidationResult = {
          file: path.resolve(candidate.file),
          diagnostics: result.diagnostics,
          ran: result.ran,
          skipped: result.skipped,
          ...(result.failedRules ? { failedRules: result.failedRules } : {}),
          ...(result.suppressedCount !== undefined
            ? { suppressedCount: result.suppressedCount }
            : {}),
        };
        scan.byFile.set(fileResult.file, fileResult);
        scan.diagnostics.push(...fileResult.diagnostics);
        scan.ran.push(...fileResult.ran);
        scan.skipped.push(...fileResult.skipped);
        scan.failedRules.push(...(fileResult.failedRules ?? []));
        scan.suppressedCount += fileResult.suppressedCount ?? 0;
      } catch (error) {
        const message = errorMessage(error);
        const abs = path.resolve(candidate.file);
        scan.errors.push({ file: abs, message });
        scan.byFile.set(abs, {
          file: abs,
          diagnostics: [],
          ran: [],
          skipped: [],
          error: message,
        });
      }
    }
    return scan;
  }

  private async ensureWorkers(count: number): Promise<void> {
    const ready: Promise<void>[] = [];
    for (let i = 0; i < count; i++) {
      const worker = createValidationWorker({
        project: this.project,
        config: this.config,
        rootDir: this.rootDir,
      });
      this.workers.push(worker);
      ready.push(waitForWorkerReady(worker));
    }
    this.workerReady = ready;
    await Promise.all(ready);
  }

  private async validateWithWorkers(
    candidates: CandidateInput[],
    workerCount: number,
  ): Promise<ScanResult> {
    if (this.workers.length < workerCount) {
      await this.ensureWorkers(workerCount);
    } else if (this.workerReady.length > 0) {
      await Promise.all(this.workerReady);
    }

    const chunks = distributeArray(candidates, workerCount);
    const results = await Promise.all(
      chunks.map(async (chunk, index) => {
        const worker = this.workers[index]!;
        return requestWorkerRun(worker, chunk);
      }),
    );

    const scan: ScanResult = {
      diagnostics: [],
      ran: [],
      skipped: [],
      failedRules: [],
      suppressedCount: 0,
      errors: [],
      byFile: new Map(),
    };
    for (const result of results) {
      for (const fileEntry of result.files ?? []) {
        const abs = path.resolve(fileEntry.file);
        const fileResult: FileValidationResult = {
          file: abs,
          diagnostics: fileEntry.diagnostics,
          ran: fileEntry.ran,
          skipped: fileEntry.skipped,
          ...(fileEntry.failedRules ? { failedRules: fileEntry.failedRules } : {}),
          ...(fileEntry.suppressedCount !== undefined
            ? { suppressedCount: fileEntry.suppressedCount }
            : {}),
          ...(fileEntry.error ? { error: fileEntry.error } : {}),
        };
        scan.byFile.set(abs, fileResult);
        scan.diagnostics.push(...fileResult.diagnostics);
        scan.ran.push(...fileResult.ran);
        scan.skipped.push(...fileResult.skipped);
        scan.failedRules.push(...(fileResult.failedRules ?? []));
        scan.suppressedCount += fileResult.suppressedCount ?? 0;
        if (fileResult.error) scan.errors.push({ file: abs, message: fileResult.error });
      }
      for (const id of result.ran ?? []) scan.ran.push(id);
    }
    // Deduplicate metadata.
    scan.ran = [...new Set(scan.ran)];
    scan.skipped = [...new Map(scan.skipped.map((rule) => [rule.id, rule])).values()];
    scan.failedRules = [...new Map(scan.failedRules.map((rule) => [rule.id, rule])).values()];
    return scan;
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    await Promise.all(
      this.workers.map(async (worker) => {
        try {
          await worker.terminate();
        } catch {}
      }),
    );
    this.workers = [];
  }
}

/**
 * Resolve the validation worker entry. Compiled dist uses the sibling .js
 * file. When running TypeScript source (tsx/vitest), Node 20/22/24 workers do
 * not reliably inherit the parent's tsx loader, so a tiny data-URL wrapper
 * loads tsx's scoped importer inside the worker and imports the .ts worker.
 */
function createValidationWorker(workerData: {
  project: TailwindProject;
  config?: TwlinterConfig;
  rootDir: string;
}): Worker {
  const jsWorker = new URL("./validation-worker.js", import.meta.url);
  if (existsSync(fileURLToPath(jsWorker))) {
    return new Worker(jsWorker, { workerData });
  }
  const tsWorker = new URL("./validation-worker.ts", import.meta.url);
  const require = createRequire(import.meta.url);
  const tsxManifestPath = require.resolve("tsx/package.json");
  const tsxApiUrl = pathToFileURL(
    path.join(path.dirname(tsxManifestPath), "dist", "esm", "api", "index.mjs"),
  ).href;
  const wrapper = [
    `import { register } from ${JSON.stringify(tsxApiUrl)};`,
    'const api = register({ namespace: "twlinter-validation-worker" });',
    `await api.import(${JSON.stringify(tsWorker.href)}, ${JSON.stringify(import.meta.url)});`,
  ].join("\n");
  const dataUrl = new URL(`data:text/javascript,${encodeURIComponent(wrapper)}`);
  return new Worker(dataUrl, { workerData });
}

function waitForWorkerReady(worker: Worker): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    let settled = false;
    const cleanup = () => {
      worker.off("message", onMessage);
      worker.off("error", onError);
      worker.off("exit", onExit);
    };
    const finish = (error?: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (error) reject(error);
      else resolve();
    };
    const onMessage = (message: { type?: string; error?: { message?: string } }) => {
      if (message.type === "ready") finish();
      else if (message.type === "init-error") {
        finish(
          new TwlinterError(
            "WORKER",
            `validation worker failed to initialize: ${message.error?.message ?? "unknown error"}`,
          ),
        );
      }
    };
    const onError = (error: Error) =>
      finish(
        new TwlinterError("WORKER", `validation worker error: ${error.message}`, { cause: error }),
      );
    const onExit = (code: number) => {
      if (!settled) {
        finish(
          new TwlinterError(
            "WORKER",
            `validation worker exited before becoming ready (code ${code})`,
          ),
        );
      }
    };
    worker.on("message", onMessage);
    worker.on("error", onError);
    worker.on("exit", onExit);
  });
}

type WorkerPayload = {
  diagnostics?: Diagnostic[];
  ran?: string[];
  skipped?: SkippedRule[];
  failedRules?: FailedRule[];
  suppressedCount?: number;
  errors?: Array<{ file: string; message: string }>;
  files?: Array<{
    file: string;
    diagnostics: Diagnostic[];
    ran: string[];
    skipped: SkippedRule[];
    failedRules?: FailedRule[];
    suppressedCount?: number;
    error?: string;
  }>;
};

function requestWorkerRun(worker: Worker, candidates: CandidateInput[]): Promise<WorkerPayload> {
  return new Promise<WorkerPayload>((resolve, reject) => {
    let settled = false;
    const cleanup = () => {
      worker.off("message", onMessage);
      worker.off("error", onError);
      worker.off("exit", onExit);
      worker.off("messageerror", onMessageError);
    };
    const finish = (error: Error | null, payload?: WorkerPayload) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (error) reject(error);
      else resolve(payload ?? {});
    };
    const onMessage = (message: {
      type?: string;
      result?: WorkerPayload;
      error?: { message?: string };
    }) => {
      if (message.type === "result") finish(null, message.result);
      else if (message.type === "init-error") {
        finish(
          new TwlinterError(
            "WORKER",
            `validation worker failed to initialize: ${message.error?.message ?? "unknown error"}`,
          ),
        );
      }
    };
    const onError = (error: Error) =>
      finish(
        new TwlinterError("WORKER", `validation worker error: ${error.message}`, { cause: error }),
      );
    const onMessageError = (error: Error) =>
      finish(
        new TwlinterError("WORKER", `validation worker message error: ${error.message}`, {
          cause: error,
        }),
      );
    const onExit = (code: number) => {
      if (!settled) {
        finish(
          new TwlinterError("WORKER", `validation worker exited without a result (code ${code})`),
        );
      }
    };
    worker.on("message", onMessage);
    worker.on("error", onError);
    worker.on("messageerror", onMessageError);
    worker.on("exit", onExit);
    try {
      worker.postMessage({ type: "run", candidates });
    } catch (error) {
      finish(
        new TwlinterError(
          "WORKER",
          `could not send work to validation worker: ${errorMessage(error)}`,
          { cause: error },
        ),
      );
    }
  });
}

async function getValidationState(project: TailwindProject): Promise<ValidationState> {
  const key = `${project.rootDir}:${project.version}`;
  const cached = stateCache.get(key);
  if (
    cached &&
    sameProject(cached.project, project) &&
    (await dependenciesUnchanged(cached.dependencies))
  ) {
    return cached.validation;
  }
  const { createValidationState } = await loadValidationApi();
  const validation = await createValidationState(project);
  const deps = await statDependencies(validation.dependencyPaths ?? []);
  if (project.version === 3)
    deps.push(...(await statDependencies([path.join(project.tailwindDir, "package.json")])));
  if (stateCache.size >= 4 && !stateCache.has(key)) {
    const oldest = stateCache.keys().next().value;
    if (oldest !== undefined) stateCache.delete(oldest);
  }
  stateCache.set(key, { project, validation, dependencies: deps });
  return validation;
}

function validationProject(project: TailwindProject): TailwindProject {
  return project;
}

function sameProject(a: TailwindProject, b: TailwindProject): boolean {
  if (a.version !== b.version || a.rootDir !== b.rootDir) return false;
  if (a.version === 4 && b.version === 4) return a.cssEntry === b.cssEntry;
  if (a.version === 3 && b.version === 3) return a.configPath === b.configPath;
  return false;
}

async function collectProjectDirectories(rootDir: string): Promise<string[]> {
  const dirs: string[] = [];
  const skip = new Set(DEFAULT_IGNORED_PATH_SEGMENTS);
  skip.add(".git");
  const walk = async (dir: string): Promise<void> => {
    if (dirs.length >= 20_000) return;
    dirs.push(dir);
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
      if (entry.name.startsWith(".") || skip.has(entry.name)) continue;
      await walk(path.join(dir, entry.name));
    }
  };
  await walk(rootDir);
  return dirs;
}

function errorCodeFor(error: unknown): "PROJECT" | "CSS_LOAD" | "WORKER" | "IO" | "INTERNAL" {
  if (error instanceof TwlinterError) return error.code as never;
  const code = (error as { code?: string } | null)?.code;
  if (code === "ENOENT" || code === "EACCES" || code === "EISDIR") return "PROJECT";
  return "INTERNAL";
}

function relativePath(rootDir: string, file: string): string {
  const absolute = path.isAbsolute(file) ? file : path.resolve(rootDir, file);
  return path.relative(rootDir, absolute).split(path.sep).join("/");
}

function mergeByRuleId<T extends SkippedRule | FailedRule>(items: T[], _rootDir: string): T[] {
  const map = new Map<string, T>();
  for (const item of items) if (!map.has(item.id)) map.set(item.id, item);
  return [...map.values()];
}

function orderByCatalog(ids: string[]): string[] {
  const set = new Set(ids);
  return RULE_IDS.filter((id) => set.has(id)).concat(
    [...set].filter((id) => !RULE_IDS.includes(id)).sort(),
  );
}

function orderRules<T extends SkippedRule | FailedRule>(rules: T[]): T[] {
  const index = new Map(RULE_IDS.map((id, i) => [id, i]));
  return [...rules].sort(
    (a, b) =>
      (index.get(a.id) ?? 9999) - (index.get(b.id) ?? 9999) ||
      (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
  );
}

function dedupeAndSort(diagnostics: Diagnostic[], sort: boolean): Diagnostic[] {
  const seen = new Set<string>();
  const out: Diagnostic[] = [];
  for (const d of diagnostics) {
    const key = `${d.file}\0${d.line}\0${d.column}\0${d.rule}\0${d.message}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(d);
  }
  if (sort) {
    out.sort((a, b) => {
      if (a.file !== b.file) return a.file < b.file ? -1 : 1;
      if (a.line !== b.line) return a.line - b.line;
      if (a.column !== b.column) return a.column - b.column;
      if (a.rule !== b.rule) return a.rule < b.rule ? -1 : 1;
      return a.message < b.message ? -1 : a.message > b.message ? 1 : 0;
    });
  }
  return out;
}

function distributeArray<T>(array: T[], n: number): T[][] {
  const chunks: T[][] = Array.from({ length: n }, () => []);
  for (let i = 0; i < array.length; i++) {
    chunks[i % n]!.push(array[i]!);
  }
  return chunks;
}

export async function cleanupProjectTempFiles(rootDir: string): Promise<number> {
  return cleanupOrphanTempFiles([rootDir]);
}

export function contentHashFor(text: string): string {
  return hashContent(text);
}

/** Clear the in-process validation state cache (useful in tests/long-lived hosts). */
export function clearValidationStateCache(): void {
  stateCache.clear();
}

// Re-exported for programmatic callers that manage baselines directly.
export { fingerprintDiagnostics };
