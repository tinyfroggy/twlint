# twlinter agent quickstart

<!-- twlinter-published-version: 0.10.0 -->

Published npm release: `0.10.0`; repo `main` may include unreleased changes
ahead of npm (see [README](../README.md) and `package.json`). Run from the
project root or pass `--root <dir>`.

## Contract

1. Scan: `twlinter --root . --json` (or `--files a.tsx,b.tsx`, `--stdin`,
   `--changed`, `--staged`; config: `twlinter.config.json`, `.twlintrc*`,
   `twlinter.json`, `package.json#twlinter`).
2. JSON schema v1: `schemaVersion`, `toolVersion`, `root`, `status`
   (`clean|warnings|findings|empty|error`), `summary` (`matchedFiles`,
   `scannedFiles`, `errorCount`, `warningCount`; `elapsedMilliseconds` is
   omitted by `--no-timing`), `rules` (`ran`/`skipped`/`failed`),
   `diagnostics` (`file`, 1-based `line`/`column`, `severity`, `rule`,
   `message`, `source`, optional `fix`/`edits`/`applicable`/`suggestions`),
   optional `skippedFiles`, `warnings`, `errors`, `changes`, `pendingChanges`,
   `appliedFixes`, `cache`, `explain`. Prefer `--format agent` for compact
   per-class-site entries (`entries[]` with `edits`, `applicable`, grouped
   `issues[]`, `summary.siteCount`/`applicableSites`).
3. Exit codes: `0` clean; `1` findings, pending `--dry-run` changes, or
   `--max-warnings` exceeded; `2` usage/config/project error, skipped files,
   failed rules/fixes, empty scan, or unhealthy `--doctor`. Treat `2` as a tool
   failure.
4. Fix safety: `--dry-run`/`--diff` shows changes; `--fix` writes only
   `fix`/`edits` atomically, converges to a fixpoint, and verifies files.
   Non-fixable findings (`applicable` false/absent) need manual edits; review
   `suggestions`. `--force` allows read-only files.
5. Context: `--explain` adds rule ran/off/skipped/failed; `--doctor [--json]`
   checks Tailwind v3/v4 and capabilities; `--print-config` prints effective
   config; `--rules --format json` lists rule metadata. `--quiet` still counts
   warnings for exit `1`. Use `--output-file <path>`, `--format
   json|agent|sarif|ndjson|github`, `--no-color`/`--color`, `--workers <n>`.
6. Suppress narrowly in any comment syntax:
   `twlint-disable-next-line rule-a, rule-b`, `twlint-disable-line rule`,
   block `twlint-disable rule` / `twlint-enable rule` (omit ids = all).
   Unknown ids warn. Baseline: `--baseline <path>`, `--suppress-all` writes
   `twlinter-baseline.json`; `--prune-baseline`, `--report-baselined`,
   `--no-baseline` manage it; baselined findings are excluded unless
   `--report-baselined`.
7. Cache/incremental: CLI cache is on by default (`--no-cache`,
   `--cache-dir <dir>`); fix/dry-run bypass it. Programmatic `lintProject` cache
   is opt-in. Use `--changed`/`--staged` for focused scans; `--daemon`/`--mcp`
   reuse warm state.

## Do / don't

- Do branch on exit code + `status`; use `--json` or
  `--format agent|sarif|ndjson|github`; never scrape pretty output.
- Do use `--root` when cwd is not the project root.
- Do check `--doctor`/`--explain` when rules are skipped (design-system rules
  need v4; v3 skips them).
- Don't `--fix` blindly, hand-edit baselines, or ignore exit `2` (unknown
  rules/invalid config are errors).

See [README](../README.md) for rules, config, plugin parity, and the
`twlinter/lint` API.
