import path from "node:path";

import { findFiles } from "./glob.js";
import { loadGitignoreLayer } from "./gitignore.js";

import {
  DEFAULT_IGNORED_PATH_SEGMENTS,
  DEFAULT_IGNORE_PATTERNS,
  DEFAULT_PATTERNS,
} from "../constants.js";

export type ResolveInputOptions = {
  /** Project root to resolve patterns against. Defaults to `process.cwd()`. */
  rootDir?: string;
  /**
   * Follow symlinked files/directories when walking (cycles are skipped).
   * Defaults to `false`, matching safe discovery behavior.
   */
  followSymlinks?: boolean;
  /**
   * Extension list used to build patterns when `files` is omitted.
   * Example: `["tsx", "php"]` -> `**\/*.{tsx,php}`.
   */
  extensions?: string[];
  /** Optional sink for non-fatal discovery warnings. */
  warnings?: string[];
};

function extensionPatterns(extensions: string[]): string[] | null {
  const normalized = extensions
    .filter((extension): extension is string => typeof extension === "string")
    .map((extension) => extension.trim().replace(/^\.+/, ""))
    .filter((extension) => extension.length > 0);
  if (normalized.length === 0) return null;
  if (normalized.length === 1) return [`**/*.${normalized[0]}`];
  return [`**/*.{${normalized.join(",")}}`];
}

export async function resolveProjectInputFiles(
  files?: string[],
  ignore?: string[],
  options: ResolveInputOptions = {},
): Promise<string[]> {
  const warnings = options.warnings;
  const rootDir = path.resolve(options.rootDir ?? process.cwd());

  let explicitFiles: string[] | undefined;
  if (files !== undefined) {
    if (Array.isArray(files)) {
      explicitFiles = files.filter((pattern): pattern is string => typeof pattern === "string");
    } else {
      warnings?.push('Invalid "files" setting: expected an array of glob patterns.');
    }
  }

  let explicitIgnore: string[] = [];
  if (ignore !== undefined) {
    if (Array.isArray(ignore)) {
      explicitIgnore = ignore.filter((pattern): pattern is string => typeof pattern === "string");
    } else {
      warnings?.push('Invalid "ignore" setting: expected an array of glob patterns.');
    }
  }

  let patterns: string[];
  if (explicitFiles && explicitFiles.length > 0) {
    patterns = explicitFiles;
  } else {
    const fromExtensions =
      Array.isArray(options.extensions) && extensionPatterns(options.extensions);
    patterns = fromExtensions || DEFAULT_PATTERNS;
  }

  const ignorePatterns = [...DEFAULT_IGNORE_PATTERNS, ...explicitIgnore];

  const matched = await findFiles(patterns, {
    cwd: rootDir,
    dot: false,
    ignore: ignorePatterns,
    followSymlinks: options.followSymlinks ?? false,
    loadIgnoreLayer: loadGitignoreLayer,
    ...(warnings ? { warnings } : {}),
  });

  return matched.filter((file) => !hasIgnoredPathSegment(path.relative(rootDir, file)));
}

const IGNORED_PATH_SEGMENTS = new Set(DEFAULT_IGNORED_PATH_SEGMENTS);

function hasIgnoredPathSegment(relativePath: string): boolean {
  return relativePath.split(path.sep).some((segment) => IGNORED_PATH_SEGMENTS.has(segment));
}
