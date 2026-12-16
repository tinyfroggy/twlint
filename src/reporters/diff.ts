import path from "node:path";

import { unifiedDiff } from "../core/diff.js";

import type { FixChange } from "../core/diff.js";

function label(prefix: string, file: string): string {
  return `${prefix}/${path.relative(process.cwd(), file).split(path.sep).join("/")}`;
}

/** A unified diff for every file a `--fix` would change. */
export function renderDiff(changes: FixChange[]): string {
  return changes
    .map((change) =>
      unifiedDiff(change.original, change.result, label("a", change.file), label("b", change.file)),
    )
    .filter((diff): diff is string => diff !== null)
    .join("\n");
}
