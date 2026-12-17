import { parentPort, workerData } from "node:worker_threads";

import {
  createValidationState,
  validateCandidateWithResult,
} from "../adapters/tailwind-language-service.js";
import { configForFile } from "../rules/config.js";
import { errorMessage } from "./errors.js";

import type { TailwindProject } from "../discovery/resolve-tailwind-project.js";
import type { Diagnostic, FailedRule, SkippedRule } from "../types.js";
import type { TwlinterConfig } from "../rules/config.js";

type WorkerData = {
  project: TailwindProject;
  config?: TwlinterConfig;
  rootDir: string;
};

const { project, config, rootDir } = workerData as WorkerData;

type WorkerResult = {
  diagnostics: Diagnostic[];
  ran: string[];
  skipped: SkippedRule[];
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

type RunMessage = {
  type: "run";
  candidates: Array<{ file: string; text: string }>;
};

function serializeError(error: unknown): { message: string; stack?: string } {
  if (error instanceof Error) return { message: error.message, stack: error.stack };
  return { message: String(error) };
}

function postInitError(error: unknown): void {
  parentPort?.postMessage({ type: "init-error", error: serializeError(error) });
}

async function main(): Promise<void> {
  let validation: Awaited<ReturnType<typeof createValidationState>>;
  try {
    validation = await createValidationState(project);
  } catch (error) {
    postInitError(error);
    return;
  }

  const { state, designSystem, dependencyPaths, theme } = validation;
  parentPort?.postMessage({
    type: "ready",
    warnings: validation.warnings ?? [],
  });

  parentPort?.on("message", async (message: RunMessage) => {
    if (!message || message.type !== "run") return;
    const diagnostics: Diagnostic[] = [];
    const ran = new Set<string>();
    const skipped = new Map<string, SkippedRule>();
    const failed = new Map<string, FailedRule>();
    const errors: Array<{ file: string; message: string }> = [];
    const files: NonNullable<WorkerResult["files"]> = [];
    let suppressedCount = 0;

    // Validate in deterministic input order even though the underlying
    // validation calls can run concurrently; this keeps rule metadata order
    // stable across workers.
    const results = await Promise.all(
      message.candidates.map(async (candidate) => {
        try {
          return {
            candidate,
            result: await validateCandidateWithResult(
              state,
              designSystem,
              candidate,
              dependencyPaths,
              theme,
              configForFile(config, candidate.file, rootDir),
              rootDir,
              validation.stylesheets,
            ),
          };
        } catch (error) {
          return { candidate, error: errorMessage(error) };
        }
      }),
    );

    for (const entry of results) {
      if ("error" in entry && entry.error) {
        errors.push({ file: entry.candidate.file, message: entry.error });
        files.push({
          file: entry.candidate.file,
          diagnostics: [],
          ran: [],
          skipped: [],
          error: entry.error,
        });
        continue;
      }
      const result = entry.result!;
      files.push({
        file: entry.candidate.file,
        diagnostics: result.diagnostics,
        ran: result.ran,
        skipped: result.skipped,
        ...(result.failedRules ? { failedRules: result.failedRules } : {}),
        ...(result.suppressedCount !== undefined
          ? { suppressedCount: result.suppressedCount }
          : {}),
      });
      diagnostics.push(...result.diagnostics);
      suppressedCount += result.suppressedCount ?? 0;
      for (const id of result.ran) ran.add(id);
      for (const rule of result.skipped) {
        if (!skipped.has(rule.id)) skipped.set(rule.id, rule);
      }
      for (const rule of result.failedRules ?? []) {
        if (!failed.has(rule.id)) failed.set(rule.id, rule);
      }
    }

    const payload: WorkerResult = {
      diagnostics,
      ran: [...ran],
      skipped: [...skipped.values()],
      ...(failed.size > 0 ? { failedRules: [...failed.values()] } : {}),
      ...(suppressedCount > 0 ? { suppressedCount } : {}),
      ...(errors.length > 0 ? { errors } : {}),
      files,
    };
    parentPort?.postMessage({ type: "result", result: payload });
  });
}

void main();
