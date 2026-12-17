import { execFileSync } from "node:child_process";

import { TwlinterError } from "./errors.js";

function git(rootDir: string, args: string[]): string {
  try {
    return execFileSync("git", ["-c", "core.quotePath=false", ...args], {
      cwd: rootDir,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      maxBuffer: 32 * 1024 * 1024,
    });
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new TwlinterError("PROJECT", `git ${args[0] ?? ""} failed: ${detail}`);
  }
}

function parseNullPaths(output: string): string[] {
  return output
    .split("\0")
    .map((line) => line.replace(/\r$/, ""))
    .filter((line) => line.length > 0);
}

/** Files changed relative to HEAD plus untracked files, relative to rootDir. */
export function listChangedFiles(rootDir: string): string[] {
  const tracked = parseNullPaths(
    git(rootDir, ["diff", "--relative", "--name-only", "-z", "--diff-filter=ACMR", "HEAD"]),
  );
  const untracked = parseNullPaths(
    git(rootDir, ["ls-files", "-z", "--others", "--exclude-standard"]),
  );
  return [...new Set([...tracked, ...untracked])].sort();
}

/** Staged files, relative to rootDir. */
export function listStagedFiles(rootDir: string): string[] {
  return parseNullPaths(
    git(rootDir, ["diff", "--cached", "--relative", "--name-only", "-z", "--diff-filter=ACMR"]),
  );
}
