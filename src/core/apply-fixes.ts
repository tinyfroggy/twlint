import { createHash, randomUUID } from "node:crypto";
import {
  access,
  chmod,
  open,
  readdir,
  readFile,
  realpath,
  rename,
  stat,
  unlink,
} from "node:fs/promises";
import { readFileSync } from "node:fs";
import { constants as fsConstants } from "node:fs";
import path from "node:path";

import type { AppliedFix, Diagnostic } from "../types.js";
import type { FixChange } from "./diff.js";

export type AppliedEdit = { start: number; end: number; text: string; expected: string };
export type ExtendedFixChange = FixChange & {
  originalHash: string;
  resultHash: string;
  edits: AppliedEdit[];
};

export type ComputeFixOptions = {
  rootDir?: string;
  /** Texts seen during validation; avoids re-reading and detects staleness. */
  texts?: Map<string, string>;
  /** Maximum number of bytes to read per file when reading from disk. */
  maxFileSize?: number;
};

export type ApplyFixOptions = {
  rootDir?: string;
  /** Refuse writes when optimistic verification fails. */
  verify?: boolean;
  /** Cross-process lock timeout in milliseconds. */
  lockTimeoutMs?: number;
  /** Override for tests/callers that already have current contents. */
  readCurrent?: (file: string) => Promise<string | undefined>;
  /** Allow writing a read-only file (mode has no owner-write bit). */
  force?: boolean;
  signal?: AbortSignal;
};

const fileLocks = new Map<string, Promise<void>>();

async function withFileLock<T>(file: string, fn: () => Promise<T>): Promise<T> {
  const previous = fileLocks.get(file) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((resolve) => {
    release = resolve;
  });
  const chained = previous.then(() => current);
  fileLocks.set(file, chained);
  await previous;
  try {
    return await fn();
  } finally {
    release();
    if (fileLocks.get(file) === chained) fileLocks.delete(file);
  }
}

export function hashContent(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

/**
 * Compute the result of every diagnostic fix without touching the disk. Fixes
 * are applied left to right, and overlapping or duplicate ranges are skipped
 * (and counted in `skippedEdits`). Only files that would actually change are
 * returned.
 */
export async function computeFixes(
  diagnostics: Diagnostic[],
  options: ComputeFixOptions = {},
): Promise<ExtendedFixChange[]> {
  const rootDir = path.resolve(options.rootDir ?? process.cwd());
  const byFile = new Map<string, Array<{ diag: Diagnostic; edit: AppliedEdit }>>();

  for (const diagnostic of diagnostics) {
    if (!diagnostic.fix) continue;
    const file = path.resolve(rootDir, diagnostic.file);
    const fixes = byFile.get(file) ?? [];
    const [start, end] = diagnostic.fix.range;
    fixes.push({
      diag: diagnostic,
      edit: {
        start,
        end,
        text: diagnostic.fix.text,
        expected: "",
      },
    });
    byFile.set(file, fixes);
  }

  const changes: ExtendedFixChange[] = [];

  for (const [file, fixes] of byFile) {
    let original: string | undefined = options.texts?.get(file);
    if (original === undefined) {
      try {
        original = await readFile(file, "utf8");
      } catch {
        continue;
      }
    }

    fixes.sort((a, b) => a.edit.start - b.edit.start || a.edit.end - b.edit.end);

    let result = "";
    let cursor = 0;
    const applied: AppliedEdit[] = [];

    for (const { edit } of fixes) {
      if (edit.start < cursor) continue;
      if (edit.start < 0 || edit.end > original.length || edit.start > edit.end) continue;

      const expected = original.slice(edit.start, edit.end);
      result += original.slice(cursor, edit.start) + edit.text;
      cursor = edit.end;
      applied.push({ ...edit, expected });
    }

    result += original.slice(cursor);

    if (result !== original) {
      changes.push({
        file,
        original,
        result,
        originalHash: hashContent(original),
        resultHash: hashContent(result),
        edits: applied,
      });
    }
  }

  return changes;
}

/** Backwards-compatible helper returning just the number of files changed. */
export async function applyFixes(
  diagnostics: Diagnostic[],
  options: ApplyFixOptions = {},
): Promise<number> {
  const changes = await computeFixes(diagnostics, { rootDir: options.rootDir });
  const results = await applyFixChanges(changes, options);
  return results.filter((entry) => entry.status === "applied").length;
}

/**
 * Apply precomputed changes atomically. Re-reads each file under a per-file
 * lock, verifies the base content hash (optimistic concurrency), and refuses
 * to write read-only files unless `force` is set. Returns per-file results;
 * one failing file never hides the others.
 */
export async function applyFixChanges(
  changes: ExtendedFixChange[],
  options: ApplyFixOptions = {},
): Promise<AppliedFix[]> {
  const results: AppliedFix[] = [];
  const sorted = [...changes].sort((a, b) => (a.file < b.file ? -1 : a.file > b.file ? 1 : 0));

  for (const change of sorted) {
    if (options.signal?.aborted) {
      results.push({ file: change.file, status: "skipped", message: "aborted" });
      continue;
    }

    const target = await realpath(change.file).catch(() => change.file);
    await withFileLock(target, async () => {
      let releaseProcessLock: (() => Promise<void>) | null | undefined;
      try {
        releaseProcessLock = await acquireProcessLock(
          target,
          options.lockTimeoutMs ?? 5000,
          options.signal,
        );
        if (!releaseProcessLock) {
          results.push({
            file: change.file,
            status: "failed",
            message: "file is locked by another process; re-run the scan",
          });
          return;
        }
        const current =
          options.readCurrent !== undefined
            ? await options.readCurrent(change.file)
            : await readFile(target, "utf8");
        if (current === undefined) {
          results.push({ file: change.file, status: "failed", message: "file no longer exists" });
          return;
        }

        const info = await stat(target);
        if ((info.mode & 0o200) === 0 && !options.force) {
          results.push({
            file: change.file,
            status: "skipped",
            message: "file is read-only; use --force to overwrite",
          });
          return;
        }

        let result: string;
        if (current === change.original) {
          result = change.result;
        } else if (options.verify === false) {
          result = change.result;
        } else {
          // The file changed since validation. If every edit's expected text
          // still appears in order, merge the non-conflicting edits safely;
          // otherwise abort rather than corrupting the file.
          const merged = mergeEditsIntoCurrent(current, change.edits, change.original);
          if (merged === null) {
            results.push({
              file: change.file,
              status: "failed",
              message:
                "file changed since it was scanned; refusing to apply stale fix ranges (re-run the scan)",
            });
            return;
          }
          result = merged;
        }

        if (result === current) {
          results.push({ file: change.file, status: "skipped", message: "already up to date" });
          return;
        }

        // Re-check just before rename in case a non-twlinter writer touched it.
        const latest = await readFile(target, "utf8");
        if (latest !== current) {
          results.push({
            file: change.file,
            status: "failed",
            message:
              "file changed since it was scanned; refusing to apply stale fix ranges (re-run the scan)",
          });
          return;
        }

        await writeFileAtomically(target, result, info.mode, options.signal);
        results.push({ file: change.file, status: "applied" });
      } catch (error) {
        results.push({
          file: change.file,
          status: "failed",
          message: error instanceof Error ? error.message : String(error),
        });
      } finally {
        if (releaseProcessLock) await releaseProcessLock();
      }
    });
  }

  return results;
}

function mergeEditsIntoCurrent(
  current: string,
  edits: AppliedEdit[],
  original: string,
): string | null {
  if (edits.length === 0) return current;
  const sorted = [...edits].sort((a, b) => a.start - b.start || a.end - b.end);

  let prefix = 0;
  while (
    prefix < original.length &&
    prefix < current.length &&
    original[prefix] === current[prefix]
  ) {
    prefix++;
  }
  let suffix = 0;
  while (
    suffix < original.length - prefix &&
    suffix < current.length - prefix &&
    original[original.length - 1 - suffix] === current[current.length - 1 - suffix]
  ) {
    suffix++;
  }
  const origMidEnd = original.length - suffix;
  const curMidEnd = current.length - suffix;
  const delta = current.length - original.length;

  let middleMap: Int32Array | null | undefined;
  const getMiddleMap = (): Int32Array | null => {
    if (middleMap !== undefined) return middleMap;
    const n = origMidEnd - prefix;
    const m = curMidEnd - prefix;
    if (n === 0) {
      middleMap = new Int32Array(0);
      return middleMap;
    }
    if (n * m > 4_000_000) {
      middleMap = null;
      return null;
    }
    const a = original.slice(prefix, origMidEnd);
    const b = current.slice(prefix, curMidEnd);
    const width = m + 1;
    const dp = new Uint32Array((n + 1) * width);
    for (let i = n - 1; i >= 0; i--) {
      for (let j = m - 1; j >= 0; j--) {
        dp[i * width + j] =
          a[i] === b[j]
            ? dp[(i + 1) * width + (j + 1)] + 1
            : Math.max(dp[(i + 1) * width + j], dp[i * width + (j + 1)]);
      }
    }
    const map = new Int32Array(n).fill(-1);
    let i = 0;
    let j = 0;
    while (i < n && j < m) {
      if (a[i] === b[j]) {
        map[i] = j;
        i++;
        j++;
      } else if (dp[(i + 1) * width + j] >= dp[i * width + (j + 1)]) {
        i++;
      } else {
        j++;
      }
    }
    middleMap = map;
    return middleMap;
  };

  let cursor = 0;
  let out = "";
  for (const edit of sorted) {
    if (!edit.expected) return null;
    let mappedStart = -1;
    let mappedEnd = -1;
    if (edit.end <= prefix) {
      mappedStart = edit.start;
      mappedEnd = edit.end;
    } else if (edit.start >= origMidEnd) {
      mappedStart = edit.start + delta;
      mappedEnd = edit.end + delta;
    } else if (edit.start >= prefix && edit.end <= origMidEnd) {
      const map = getMiddleMap();
      if (!map) return null;
      const startIndex = edit.start - prefix;
      const lastIndex = edit.end - 1 - prefix;
      if (startIndex < 0 || lastIndex < 0 || startIndex >= map.length || lastIndex >= map.length) {
        return null;
      }
      const mappedStartLocal = map[startIndex]!;
      const mappedLastLocal = map[lastIndex]!;
      if (mappedStartLocal < 0 || mappedLastLocal < 0) return null;
      mappedStart = prefix + mappedStartLocal;
      mappedEnd = prefix + mappedLastLocal + 1;
    } else {
      return null;
    }
    if (
      mappedStart < cursor ||
      mappedEnd < mappedStart ||
      mappedEnd > current.length ||
      current.slice(mappedStart, mappedEnd) !== edit.expected
    ) {
      return null;
    }
    // Require immediate boundary characters to match, which rejects relocating
    // an edit onto a newly inserted duplicate token.
    const beforeOrig = edit.start > 0 ? original[edit.start - 1] : undefined;
    const beforeCur = mappedStart > 0 ? current[mappedStart - 1] : undefined;
    const afterOrig = edit.end < original.length ? original[edit.end] : undefined;
    const afterCur = mappedEnd < current.length ? current[mappedEnd] : undefined;
    if (beforeOrig !== beforeCur || afterOrig !== afterCur) return null;
    out += current.slice(cursor, mappedStart) + edit.text;
    cursor = mappedEnd;
  }
  out += current.slice(cursor);
  return out;
}

function lockPathFor(file: string): string {
  return path.join(path.dirname(file), `.${path.basename(file)}.twlinter.lock`);
}

/**
 * Cross-process optimistic lock. Uses O_EXCL on a sibling lock file carrying
 * the owner pid; stale locks from dead processes are reclaimed. Returns null
 * if the lock could not be acquired within the timeout.
 */
async function acquireReclaimLock(lock: string): Promise<(() => Promise<void>) | null> {
  const reclaim = `${lock}.reclaim`;
  const token = `${process.pid}:${randomUUID()}`;
  try {
    const handle = await open(
      reclaim,
      fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL,
      0o600,
    );
    await handle.writeFile(token, "utf8");
    await handle.close();
    return async () => {
      await unlink(reclaim).catch(() => {});
    };
  } catch (error) {
    const code = (error as { code?: string } | null)?.code;
    if (code !== "EEXIST") return null;
    try {
      const text = readFileSync(reclaim, "utf8").trim();
      const owner = Number.parseInt(text.split(":")[0] ?? "", 10);
      const info = await stat(reclaim);
      if (
        !Number.isInteger(owner) ||
        owner <= 0 ||
        !isProcessAlive(owner) ||
        Date.now() - info.mtimeMs > 30_000
      ) {
        await unlink(reclaim).catch(() => {});
      }
    } catch {
      await unlink(reclaim).catch(() => {});
    }
    return null;
  }
}

async function acquireProcessLock(
  file: string,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<(() => Promise<void>) | null> {
  const lock = lockPathFor(file);
  const deadline = Date.now() + Math.max(0, timeoutMs);
  while (true) {
    if (signal?.aborted) return null;
    const token = `${process.pid}:${randomUUID()}`;
    try {
      const handle = await open(
        lock,
        fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL,
        0o600,
      );
      await handle.writeFile(token, "utf8");
      await handle.close();
      return async () => {
        try {
          if (readFileSync(lock, "utf8").trim() === token) {
            await unlink(lock).catch(() => {});
          }
        } catch {
          // Already released/reclaimed.
        }
      };
    } catch (error) {
      const code = (error as { code?: string } | null)?.code;
      if (code !== "EEXIST") return null;
      let stale = false;
      try {
        const text = readFileSync(lock, "utf8").trim();
        const owner = Number.parseInt(text.split(":")[0] ?? "", 10);
        const info = await stat(lock);
        if (!Number.isInteger(owner) || owner <= 0) stale = Date.now() - info.mtimeMs > 2000;
        else if (!isProcessAlive(owner)) stale = true;
        else if (Date.now() - info.mtimeMs > 30_000) stale = true;
      } catch {
        stale = true;
      }
      if (stale) {
        const releaseReclaim = await acquireReclaimLock(lock);
        if (releaseReclaim) {
          try {
            // Re-verify under the reclaim lock before unlinking.
            let stillStale = false;
            try {
              const text = readFileSync(lock, "utf8").trim();
              const owner = Number.parseInt(text.split(":")[0] ?? "", 10);
              const info = await stat(lock);
              if (!Number.isInteger(owner) || owner <= 0)
                stillStale = Date.now() - info.mtimeMs > 2000;
              else if (!isProcessAlive(owner)) stillStale = true;
              else if (Date.now() - info.mtimeMs > 30_000) stillStale = true;
            } catch {
              stillStale = true;
            }
            if (stillStale) await unlink(lock).catch(() => {});
          } finally {
            await releaseReclaim();
          }
          continue;
        }
      }
      if (Date.now() >= deadline) return null;
      await new Promise((resolve) => setTimeout(resolve, 8 + Math.floor(Math.random() * 12)));
    }
  }
}

/**
 * Replace a file by writing a sibling temp file and renaming it into place, so
 * a crash mid-write cannot leave a truncated source file behind. The original
 * file's permissions are preserved. Uses O_EXCL + random suffix so parallel
 * fixers can never collide on a temp name.
 */
export async function writeFileAtomically(
  file: string,
  contents: string,
  mode: number,
  signal?: AbortSignal,
): Promise<void> {
  if (signal?.aborted) throw new Error("aborted");
  const target = await realpath(file).catch(() => file);
  const directory = path.dirname(target);
  const temp = path.join(
    directory,
    `.${path.basename(target)}.twlinter-${process.pid}-${randomUUID()}.tmp`,
  );

  const handle = await open(
    temp,
    fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL,
    mode,
  );
  try {
    await handle.writeFile(contents, "utf8");
    await handle.close();
    await chmod(temp, mode);
    if (signal?.aborted) throw new Error("aborted");
    await rename(temp, target);
  } catch (error) {
    await handle.close().catch(() => {});
    await unlink(temp).catch(() => {});
    throw error;
  }
}

/**
 * Remove `.twlinter-*.tmp` leftovers whose owning process is gone. Temp files
 * belonging to live concurrent processes are left alone.
 */
export async function cleanupOrphanTempFiles(directories: Iterable<string>): Promise<number> {
  let removed = 0;
  const seen = new Set<string>();
  for (const directory of directories) {
    const dir = path.resolve(directory);
    if (seen.has(dir)) continue;
    seen.add(dir);
    let entries: string[];
    try {
      entries = await readdir(dir);
    } catch {
      continue;
    }
    for (const name of entries) {
      const match = /^\.(?:.*)\.twlinter-(\d+)-[0-9a-f-]+\.tmp$/i.exec(name);
      if (!match) continue;
      const pid = Number.parseInt(match[1] ?? "", 10);
      if (!Number.isInteger(pid) || pid <= 0) continue;
      if (isProcessAlive(pid)) continue;
      await unlink(path.join(dir, name)).catch(() => {});
      removed++;
    }
  }
  return removed;
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as { code?: string }).code === "EPERM";
  }
}

/** Check whether a file exists and is writable without modifying it. */
export async function isWritable(file: string): Promise<boolean> {
  try {
    await access(file, fsConstants.W_OK);
    return true;
  } catch {
    return false;
  }
}
