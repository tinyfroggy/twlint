import path from "node:path";

import { findFiles } from "./glob.js";
import { loadGitignore } from "./gitignore.js";

import {
  DEFAULT_IGNORED_PATH_SEGMENTS,
  DEFAULT_IGNORE_PATTERNS,
  DEFAULT_PATTERNS,
} from "../constants.js";

export async function resolveProjectInputFiles(
  files?: string[],
  ignore?: string[],
): Promise<string[]> {
  const patterns = files && files.length > 0 ? files : DEFAULT_PATTERNS;
  const ignorePatterns = [...DEFAULT_IGNORE_PATTERNS, ...(ignore ?? [])];

  const cwd = process.cwd();
  const gitignore = await loadGitignore(cwd);
  const matched = await findFiles(patterns, {
    cwd,
    dot: false,
    ignore: ignorePatterns,
    ...(gitignore ? { isIgnored: gitignore } : {}),
  });

  return matched.filter((file) => !hasIgnoredPathSegment(path.relative(cwd, file)));
}

const IGNORED_PATH_SEGMENTS = new Set(DEFAULT_IGNORED_PATH_SEGMENTS);

function hasIgnoredPathSegment(relativePath: string): boolean {
  return relativePath.split(path.sep).some((segment) => IGNORED_PATH_SEGMENTS.has(segment));
}
