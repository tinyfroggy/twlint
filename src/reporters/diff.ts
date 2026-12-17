import path from "node:path";

import { unifiedDiff } from "../core/diff.js";

import type { FixChange } from "../core/diff.js";

export type DiffOptions = { rootDir?: string };

function label(prefix: string, file: string, rootDir: string): string {
  const relative = path.isAbsolute(file) ? path.relative(rootDir, file) : file;
  return `${prefix}/${relative.split(path.sep).join("/")}`;
}

/** A unified diff for every file a `--fix` would change. */
export function renderDiff(changes: FixChange[], options: DiffOptions = {}): string {
  const rootDir = options.rootDir ?? process.cwd();
  return changes
    .map((change) =>
      unifiedDiff(
        change.original,
        change.result,
        label("a", change.file, rootDir),
        label("b", change.file, rootDir),
      ),
    )
    .filter((diff): diff is string => diff !== null)
    .join("\n");
}
