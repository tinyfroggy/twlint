import { createHash } from "node:crypto";
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import type { Diagnostic, FailedRule, SkippedRule } from "../types.js";

const CACHE_SCHEMA = 1;

export type CachedFileEntry = {
  size: number;
  mtimeMs: number;
  relevant?: boolean;
  skippedReason?: string;
  diagnostics: Diagnostic[];
  warnings?: string[];
  ranRules: string[];
  skippedRules: SkippedRule[];
  failedRules?: FailedRule[];
  suppressedCount?: number;
};

export type CachedDependency = {
  path: string;
  size: number;
  mtimeMs: number;
};

export type DiskCache = {
  schema: number;
  toolVersion: string;
  configHash: string;
  rootDir: string;
  tailwindVersion?: 3 | 4;
  project?: unknown;
  dependencies: CachedDependency[];
  /** CSS candidates discovered in the project tree at cache-write time. */
  cssFiles?: CachedDependency[];
  /** Directories walked to discover CSS candidates (checked for new/removed files). */
  cssDirs?: CachedDependency[];
  files: Record<string, CachedFileEntry>;
};

export type CacheOptions = {
  enabled: boolean;
  dir?: string;
};

export function defaultCacheDir(rootDir: string): string {
  if (process.env.TWLINTER_CACHE_DIR) return process.env.TWLINTER_CACHE_DIR;
  const cacheRoot = process.env.XDG_CACHE_HOME || path.join(os.homedir(), ".cache");
  const key = createHash("sha256").update(path.resolve(rootDir)).digest("hex").slice(0, 16);
  return path.join(cacheRoot, "twlinter", key);
}

export function cacheFilePath(rootDir: string, dir?: string): string {
  return path.join(dir ?? defaultCacheDir(rootDir), `cache-v${CACHE_SCHEMA}.json`);
}

export function hashCacheKey(...parts: unknown[]): string {
  return createHash("sha256").update(JSON.stringify(parts)).digest("hex");
}

export async function loadDiskCache(rootDir: string, dir?: string): Promise<DiskCache | null> {
  try {
    const text = await readFile(cacheFilePath(rootDir, dir), "utf8");
    const parsed = JSON.parse(text) as Partial<DiskCache>;
    if (parsed.schema !== CACHE_SCHEMA) return null;
    if (parsed.rootDir !== path.resolve(rootDir)) return null;
    if (typeof parsed.files !== "object" || parsed.files === null) return null;
    return {
      schema: CACHE_SCHEMA,
      toolVersion: String(parsed.toolVersion ?? ""),
      configHash: String(parsed.configHash ?? ""),
      rootDir: path.resolve(rootDir),
      tailwindVersion: parsed.tailwindVersion,
      project: parsed.project,
      dependencies: Array.isArray(parsed.dependencies) ? parsed.dependencies : [],
      ...(Array.isArray(parsed.cssFiles)
        ? { cssFiles: parsed.cssFiles as CachedDependency[] }
        : {}),
      ...(Array.isArray(parsed.cssDirs) ? { cssDirs: parsed.cssDirs as CachedDependency[] } : {}),
      files: parsed.files as Record<string, CachedFileEntry>,
    };
  } catch {
    return null;
  }
}

export async function saveDiskCache(
  rootDir: string,
  cache: DiskCache,
  dir?: string,
): Promise<void> {
  try {
    const file = cacheFilePath(rootDir, dir);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, JSON.stringify(cache), "utf8");
  } catch {
    // Cache writes are best-effort and must never fail a lint run.
  }
}

export async function dependenciesUnchanged(dependencies: CachedDependency[]): Promise<boolean> {
  for (const dependency of dependencies) {
    try {
      const info = await stat(dependency.path);
      if (info.size !== dependency.size || info.mtimeMs !== dependency.mtimeMs) {
        return false;
      }
    } catch {
      return false;
    }
  }
  return true;
}

export async function cssCandidatesUnchanged(
  cached: CachedDependency[] | undefined,
  files: Iterable<string>,
): Promise<boolean> {
  if (!cached) return false;
  const current = await statDependencies(files);
  if (current.length !== cached.length) return false;
  const byPath = new Map(cached.map((dependency) => [dependency.path, dependency]));
  for (const dependency of current) {
    const previous = byPath.get(dependency.path);
    if (!previous) return false;
    if (previous.size !== dependency.size || previous.mtimeMs !== dependency.mtimeMs) {
      return false;
    }
  }
  return true;
}

export async function statDependencies(paths: Iterable<string>): Promise<CachedDependency[]> {
  const out: CachedDependency[] = [];
  const seen = new Set<string>();
  for (const file of paths) {
    const absolute = path.resolve(file);
    if (seen.has(absolute)) continue;
    seen.add(absolute);
    try {
      const info = await stat(absolute);
      out.push({ path: absolute, size: info.size, mtimeMs: info.mtimeMs });
    } catch {
      // Missing dependency will invalidate on next run.
    }
  }
  return out;
}

export function relativeCacheKey(rootDir: string, file: string): string {
  const absolute = path.isAbsolute(file) ? file : path.resolve(rootDir, file);
  return path.relative(rootDir, absolute).split(path.sep).join("/");
}
