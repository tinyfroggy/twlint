import { readFile } from "node:fs/promises";
import path from "node:path";

import { globCharacterClassToRegExp } from "./glob.js";

import type { IgnoreLayer } from "./glob.js";

/**
 * `.gitignore` support for file discovery.
 *
 * Supports line-based patterns with Git wildmatch escaping:
 * comments, blank lines, negation (`!`), escaped leading `#`/`!`,
 * directory-only patterns (trailing unescaped `/`), anchored patterns
 * (leading or embedded unescaped `/`), escaped trailing spaces, character
 * classes, and `**` globstars. A leading `\` escapes the next character, so
 * `\*.log` matches the literal filename `*.log` rather than `*.log` globs.
 *
 * Nested `.gitignore` files are loaded by the walker as separate layers
 * scoped to their directory; deeper layers override ancestor layers, and
 * ignored directories are pruned (matching Git's rule that a file inside an
 * ignored directory cannot be re-included).
 */
type Rule = {
  negated: boolean;
  dirOnly: boolean;
  basenameOnly: boolean;
  matcher: RegExp;
};

export type IgnoreMatcher = (relativePosix: string, isDirectory: boolean) => boolean;

function escapeRegExp(value: string): string {
  return value.replace(/[\\^$.*+?()[\]{}|]/g, "\\$&");
}

function countTrailingBackslashes(value: string, end: number): number {
  let count = 0;
  for (let i = end - 1; i >= 0 && value[i] === "\\"; i--) count++;
  return count;
}

function stripTrailingUnescapedSpaces(line: string): string {
  let end = line.length;
  while (end > 0 && line[end - 1] === " ") {
    if (countTrailingBackslashes(line, end - 1) % 2 === 1) break;
    end--;
  }
  return line.slice(0, end);
}

function hasUnescapedSlash(pattern: string): boolean {
  let i = 0;
  while (i < pattern.length) {
    const ch = pattern[i]!;
    if (ch === "\\") {
      i += 2;
      continue;
    }
    if (ch === "[") {
      const cls = globCharacterClassToRegExp(pattern, i);
      if (cls) {
        i = cls.nextIndex;
        continue;
      }
    }
    if (ch === "/") return true;
    i++;
  }
  return false;
}

function splitSegments(pattern: string): string[] {
  const segments: string[] = [];
  let current = "";
  let i = 0;
  while (i < pattern.length) {
    const ch = pattern[i]!;
    if (ch === "\\") {
      current += ch;
      if (i + 1 < pattern.length) current += pattern[++i]!;
      i++;
      continue;
    }
    if (ch === "[") {
      const cls = globCharacterClassToRegExp(pattern, i);
      if (cls) {
        current += pattern.slice(i, cls.nextIndex);
        i = cls.nextIndex;
        continue;
      }
    }
    if (ch === "/") {
      if (current.length > 0) segments.push(current);
      current = "";
      i++;
      continue;
    }
    current += ch;
    i++;
  }
  if (current.length > 0) segments.push(current);
  return segments;
}

function compileSegment(segment: string): string {
  let out = "";
  let i = 0;
  while (i < segment.length) {
    const ch = segment[i]!;

    if (ch === "\\") {
      if (i + 1 < segment.length) {
        out += escapeRegExp(segment[i + 1]!);
        i += 2;
      } else {
        out += "\\\\";
        i++;
      }
      continue;
    }

    if (ch === "*") {
      let j = i;
      while (j < segment.length && segment[j] === "*") j++;
      out += "[^/]*";
      i = j;
      continue;
    }

    if (ch === "?") {
      out += "[^/]";
      i++;
      continue;
    }

    if (ch === "[") {
      const cls = globCharacterClassToRegExp(segment, i);
      if (cls) {
        out += cls.source;
        i = cls.nextIndex;
      } else {
        out += "\\[";
        i++;
      }
      continue;
    }

    out += escapeRegExp(ch);
    i++;
  }
  return out;
}

function compilePattern(pattern: string): string {
  const rawSegments = splitSegments(pattern);
  const segments: string[] = [];
  for (const segment of rawSegments) {
    if (segment === "**" && segments.at(-1) === "**") continue;
    segments.push(segment);
  }

  if (segments.length === 0) return "^$";

  let out = "^";
  for (let i = 0; i < segments.length; i++) {
    const segment = segments[i]!;
    const last = i === segments.length - 1;

    if (segment === "**") {
      if (segments.length === 1) out += ".*";
      else if (i === 0) out += "(?:.*/)?";
      else if (last) out += "/.*";
      else out += "/(?:.*/)?";
      continue;
    }

    if (i > 0 && segments[i - 1] !== "**") out += "/";
    out += compileSegment(segment);
  }
  out += "$";
  return out;
}

function parseRule(rawLine: string): Rule | null {
  let line = rawLine.replace(/\r$/, "");
  line = stripTrailingUnescapedSpaces(line);
  if (line.length === 0 || line.startsWith("#")) return null;

  let negated = false;
  if (line.startsWith("!")) {
    negated = true;
    line = line.slice(1);
    if (line.length === 0) return null;
  }

  // A trailing unescaped `/` marks a directory-only pattern.
  let dirOnly = false;
  if (line.endsWith("/") && countTrailingBackslashes(line, line.length - 1) % 2 === 0) {
    dirOnly = true;
    line = line.slice(0, -1);
  }
  if (line.length === 0) return null;

  let anchored = false;
  if (line.startsWith("/")) {
    anchored = true;
    line = line.slice(1);
  }
  if (line.length === 0) return null;
  if (hasUnescapedSlash(line)) anchored = true;

  let matcher: RegExp;
  try {
    matcher = new RegExp(compilePattern(line));
  } catch {
    // Defensive: match the pattern literally if compilation fails.
    matcher = new RegExp(`^${escapeRegExp(line)}$`);
  }

  return {
    negated,
    dirOnly,
    basenameOnly: !anchored,
    matcher,
  };
}

/** Parse one `.gitignore` file into a layer scoped to `dir`. */
export function parseGitignoreLayer(content: string, dir: string): IgnoreLayer | null {
  const rules = content
    .split("\n")
    .map(parseRule)
    .filter((rule): rule is Rule => rule !== null);

  if (rules.length === 0) return null;

  const absoluteDir = path.resolve(dir);
  return {
    dir: absoluteDir,
    evaluate(relativePosix, isDirectory) {
      const normalized = relativePosix.replace(/\\/g, "/");
      let result: boolean | null = null;
      for (const rule of rules) {
        if (rule.dirOnly && !isDirectory) continue;

        const candidate = rule.basenameOnly
          ? normalized.slice(normalized.lastIndexOf("/") + 1)
          : normalized;
        if (!rule.matcher.test(candidate)) continue;
        result = !rule.negated;
      }
      return result;
    },
  };
}

/** Read and compile the `.gitignore` in `dir` as a scoped layer. */
export async function loadGitignoreLayer(dir: string): Promise<IgnoreLayer | null> {
  const absoluteDir = path.resolve(dir);
  let content: string;
  try {
    content = await readFile(path.join(absoluteDir, ".gitignore"), "utf8");
  } catch {
    return null;
  }
  return parseGitignoreLayer(content, absoluteDir);
}

/** Single-file `.gitignore` matcher relative to `dir` (root/general helper). */
export async function loadGitignore(dir: string): Promise<IgnoreMatcher | null> {
  const layer = await loadGitignoreLayer(dir);
  if (!layer) return null;
  return (relativePosix, isDirectory) => layer.evaluate(relativePosix, isDirectory) === true;
}
