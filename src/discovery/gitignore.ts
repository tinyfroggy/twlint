import { readFile } from "node:fs/promises";
import path from "node:path";

import { globToRegExp } from "./glob.js";

/**
 * Root `.gitignore` support for file discovery.
 *
 * Only line-based patterns from the project's root `.gitignore` are read:
 * comments, blank lines, negation (`!`), directory-only patterns (trailing
 * `/`), anchored patterns (leading or embedded `/`), and glob patterns.
 * Matching an ignored directory prunes it and its contents, matching Git's
 * rule that a file inside an ignored directory cannot be re-included.
 */
type Rule = {
  negated: boolean;
  dirOnly: boolean;
  basenameOnly: boolean;
  matcher: RegExp;
};

export type IgnoreMatcher = (relativePosix: string, isDirectory: boolean) => boolean;

function parseRule(rawLine: string): Rule | null {
  let line = rawLine.replace(/\r$/, "");
  // Trailing spaces are ignored unless escaped; keep the simple case.
  line = line.replace(/(?<!\\)\s+$/, "");
  if (!line || line.startsWith("#")) return null;

  let negated = false;
  if (line.startsWith("!")) {
    negated = true;
    line = line.slice(1);
  }
  if (line.startsWith("\\")) line = line.slice(1);
  if (!line) return null;

  const dirOnly = line.endsWith("/");
  if (dirOnly) line = line.slice(0, -1);

  const anchored = line.startsWith("/") || line.includes("/");
  if (line.startsWith("/")) line = line.slice(1);
  if (!line) return null;

  return {
    negated,
    dirOnly,
    basenameOnly: !anchored,
    matcher: globToRegExp(line),
  };
}

export async function loadGitignore(cwd: string): Promise<IgnoreMatcher | null> {
  let content: string;
  try {
    content = await readFile(path.join(cwd, ".gitignore"), "utf8");
  } catch {
    return null;
  }

  const rules = content
    .split("\n")
    .map(parseRule)
    .filter((rule): rule is Rule => rule !== null);

  if (rules.length === 0) return null;

  return (relativePosix, isDirectory) => {
    let ignored = false;
    for (const rule of rules) {
      if (rule.dirOnly && !isDirectory) continue;

      const candidate = rule.basenameOnly
        ? relativePosix.slice(relativePosix.lastIndexOf("/") + 1)
        : relativePosix;
      if (!rule.matcher.test(candidate)) continue;

      ignored = !rule.negated;
    }
    return ignored;
  };
}
