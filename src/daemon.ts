import { createRequire } from "node:module";
import path from "node:path";

import { lintProject } from "./core/lint-project.js";
import { runDoctor } from "./core/doctor.js";
import { loadConfig } from "./rules/load-config.js";
import { configWarnings, resolveConfig } from "./rules/config.js";
import { RULE_BY_ID } from "./rules/catalog.js";
import { errorMessage, TwlinterError } from "./core/errors.js";

import type { LintOptions } from "./core/lint-project.js";

const require = createRequire(import.meta.url);
const { version: TOOL_VERSION } = require("../package.json") as { version: string };

export type DaemonRequest = {
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
};

export type DaemonResponse = {
  id?: string | number | null;
  ok: boolean;
  result?: unknown;
  error?: { code: string; message: string };
};

export type DaemonOptions = {
  defaultRoot?: string;
  customRules?: LintOptions["customRules"];
};

/**
 * Handle one daemon request against the shared engine. Kept separate from the
 * stdio loop so tests and MCP can call the same dispatch logic.
 */
export async function dispatchDaemonRequest(
  request: DaemonRequest,
  options: DaemonOptions = {},
): Promise<DaemonResponse> {
  if (
    typeof request !== "object" ||
    request === null ||
    Array.isArray(request) ||
    typeof (request as { method?: unknown }).method !== "string"
  ) {
    return {
      id: null,
      ok: false,
      error: {
        code: "USAGE",
        message: "Invalid daemon request: expected an object with a method.",
      },
    };
  }
  const id = request.id ?? null;
  const params = request.params ?? {};
  try {
    switch (request.method) {
      case "ping":
        return { id, ok: true, result: { version: TOOL_VERSION, pid: process.pid } };
      case "lint": {
        const rootDir = resolveRoot(params.rootDir ?? params.root ?? options.defaultRoot);
        const lintOptions: LintOptions = {
          rootDir,
          ...(Array.isArray(params.files) ? { files: params.files as string[] } : {}),
          ...(params.fix === true ? { fix: true } : {}),
          ...(params.dryRun === true ? { dryRun: true } : {}),
          ...(typeof params.configPath === "string" ? { configPath: params.configPath } : {}),
          ...(params.noConfig === true ? { noConfig: true } : {}),
          ...(params.changed === true ? { changed: true } : {}),
          ...(params.staged === true ? { staged: true } : {}),
          ...(typeof params.cache === "boolean" ? { cache: params.cache } : { cache: true }),
          ...(typeof params.cacheDir === "string" ? { cacheDir: params.cacheDir } : {}),
          ...(typeof params.workers === "number" ? { workers: params.workers } : {}),
          ...(params.force === true ? { force: true } : {}),
          ...(params.deterministic === true ? { deterministic: true } : {}),
          ...(params.noBaseline === true ? { noBaseline: true } : {}),
          ...(params.suppressAll === true ? { suppressAll: true } : {}),
          ...(params.pruneBaseline === true ? { pruneBaseline: true } : {}),
          ...(params.includeBaselined === true ? { includeBaselined: true } : {}),
          ...(typeof params.baselinePath === "string" ? { baselinePath: params.baselinePath } : {}),
          ...(params.explain === true ? { includeFileList: false } : {}),
          ...(options.customRules ? { customRules: options.customRules } : {}),
        };
        const result = await lintProject(lintOptions);
        if (params.explain === true) {
          const loaded =
            params.noConfig === true
              ? { config: null }
              : loadConfig(
                  rootDir,
                  typeof params.configPath === "string" ? params.configPath : undefined,
                );
          const resolved = resolveConfig(loaded.config);
          const ran = new Set(result.ranRules);
          const skipped = new Map(result.skippedRules.map((rule) => [rule.id, rule]));
          const failed = new Map((result.failedRules ?? []).map((rule) => [rule.id, rule]));
          return {
            id,
            ok: true,
            result: {
              ...result,
              explain: resolved.all.map((rule) => {
                const id = rule.meta.id;
                if (failed.has(id))
                  return { id, status: "failed", reason: failed.get(id)!.message };
                if (skipped.has(id) && ran.has(id)) {
                  return { id, status: "partial", reason: skipped.get(id)!.reason };
                }
                if (skipped.has(id))
                  return { id, status: "skipped", reason: skipped.get(id)!.reason };
                if (ran.has(id)) return { id, status: "ran" };
                if (rule.severity === "off") return { id, status: "off" };
                return { id, status: "idle", reason: "no findings" };
              }),
            },
          };
        }
        return { id, ok: true, result };
      }
      case "rules": {
        const rootDir = resolveRoot(params.rootDir ?? params.root ?? options.defaultRoot);
        const loaded =
          params.noConfig === true
            ? { config: null, warnings: [] }
            : loadConfig(
                rootDir,
                typeof params.configPath === "string" ? params.configPath : undefined,
              );
        const resolved = resolveConfig(loaded.config);
        return {
          id,
          ok: true,
          result: {
            schemaVersion: 1,
            toolVersion: TOOL_VERSION,
            configWarnings: configWarnings(resolved),
            rules: resolved.all.map((rule) => {
              const meta = RULE_BY_ID.get(rule.meta.id)!;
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
              };
            }),
          },
        };
      }
      case "doctor": {
        const rootDir = resolveRoot(params.rootDir ?? params.root ?? options.defaultRoot);
        const loaded =
          params.noConfig === true
            ? { config: null }
            : loadConfig(
                rootDir,
                typeof params.configPath === "string" ? params.configPath : undefined,
              );
        const report = await runDoctor(
          rootDir,
          loaded.config ?? null,
          loaded.config?.cssEntry ? { cssEntry: loaded.config.cssEntry } : {},
        );
        return { id, ok: true, result: report };
      }
      case "shutdown":
        return { id, ok: true, result: { shutdown: true } };
      default:
        return {
          id,
          ok: false,
          error: { code: "USAGE", message: `Unknown daemon method: ${request.method}` },
        };
    }
  } catch (error) {
    return {
      id,
      ok: false,
      error: {
        code: error instanceof TwlinterError ? error.code : "INTERNAL",
        message: errorMessage(error),
      },
    };
  }
}

function resolveRoot(value: unknown): string {
  return path.resolve(typeof value === "string" && value ? value : process.cwd());
}

/**
 * Minimal stdio NDJSON daemon: one JSON request per line, one JSON response
 * per line. Holds the validation state/design system in memory across calls,
 * so repeated small scans avoid process startup and Tailwind warmup.
 */
export async function runDaemon(
  options: DaemonOptions & { input?: NodeJS.ReadableStream; output?: NodeJS.WritableStream } = {},
): Promise<number> {
  const input = (options.input ?? process.stdin) as import("node:stream").Readable;
  const output = (options.output ?? process.stdout) as import("node:stream").Writable;
  let buffer = "";
  let queue = Promise.resolve();
  let shutdown = false;

  const write = (response: DaemonResponse): void => {
    output.write(`${JSON.stringify(response)}\n`);
  };
  const onSignal = (signal: NodeJS.Signals) => {
    process.exit(signal === "SIGINT" ? 130 : 143);
  };
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);
  const finish = () => {
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
    input.removeAllListeners?.("data");
    input.removeAllListeners?.("end");
    input.removeAllListeners?.("error");
    input.destroy?.();
  };

  await new Promise<void>((resolve) => {
    input.setEncoding?.("utf8");
    input.on("data", (chunk: string | Buffer) => {
      buffer += typeof chunk === "string" ? chunk : chunk.toString("utf8");
      let newline = buffer.indexOf("\n");
      while (newline !== -1) {
        const line = buffer.slice(0, newline).trim();
        buffer = buffer.slice(newline + 1);
        newline = buffer.indexOf("\n");
        if (!line) continue;
        queue = queue.then(async () => {
          let response: DaemonResponse;
          try {
            const request = JSON.parse(line) as DaemonRequest;
            response = await dispatchDaemonRequest(request, options);
          } catch (error) {
            response = {
              id: null,
              ok: false,
              error: { code: "USAGE", message: `Invalid request JSON: ${errorMessage(error)}` },
            };
          }
          write(response);
          if (
            response.ok &&
            response.result &&
            (response.result as { shutdown?: boolean }).shutdown
          ) {
            shutdown = true;
            finish();
            resolve();
          }
        });
      }
    });
    input.on("end", () => {
      queue
        .then(() => {
          finish();
          resolve();
        })
        .catch(() => resolve());
    });
    input.on("error", () => resolve());
  });

  await queue.catch(() => {});
  process.off("SIGINT", onSignal);
  process.off("SIGTERM", onSignal);
  return shutdown ? 0 : 0;
}
