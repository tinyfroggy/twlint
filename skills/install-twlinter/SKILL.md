---
name: install-twlinter
description: Install and run twlinter, the zero-config Tailwind CSS linter, in a project. Use when adding twlinter or fixing reported non-canonical Tailwind classes.
---

# Install and run twlinter

twlinter is zero-config: there is no ruleset to choose and no config file to
create. Keep the setup small and let the reported findings drive the work.

<!-- twlinter-published-version: 0.10.0 -->

> **Version note:** Published npm release: `0.10.0`. `npx twlinter@latest`
> currently resolves to 0.10.0; the repository `main` and this skill may
> describe unreleased changes ahead of npm (see `package.json`). Pin
> `npx twlinter@0.10.0` for a known published version, or use a repository
> checkout (`npm install && node dist/cli.js`) for unreleased features. Check
> `twlinter --version` and `--help` if behavior differs. Workflow contract:
> https://github.com/tinyfroggy/twlint/blob/main/docs/AGENT-QUICKSTART.md

## Inspect the project

Detect the package manager from the lockfile and project metadata. Confirm the
project uses Tailwind CSS v3 or v4:

- v4: `tailwindcss` v4 is a dependency and the CSS entry imports Tailwind
  (`@import "tailwindcss"`).
- v3: `tailwindcss` v3 is a dependency, with `tailwind.config.*` or the v3
  defaults when no config exists.

Note the source directories and the CSS entry or config file; twlinter finds
these on its own. Use `--root <dir>` if the project root is not the current
directory. If `tailwindcss` is older than v3 (or a newer major twlinter does
not support), stop and tell the user that twlinter supports Tailwind CSS v3
and v4 only.

Complete when the package manager, Tailwind version, and source layout are
known.

## Run the scan

From the project root:

```bash
npx twlinter@latest --json
```

Check the exit code: `0` clean, `1` findings (or pending `--dry-run` changes /
`--max-warnings` exceeded), `2` usage/config/project error, skipped files,
failed rules/fixes, empty scan, or unhealthy doctor — treat `2` as a tool or
config error, not clean. Read JSON schema v1 fields (`status`, `summary`,
`rules.ran`/`skipped`/`failed`, `diagnostics` with 1-based line/column and
`fix`/`edits`/`applicable`/`suggestions`, plus optional `skippedFiles`,
`warnings`, `errors`, `changes`, `pendingChanges`, `appliedFixes`, `cache`,
`explain`).

For focused scans use `--root <dir>`, `--files <paths/globs>`, `--stdin`
(newline-separated paths), `--changed` (git working tree + untracked), or
`--staged`. Use `--format agent` for compact one-entry-per-class-site output
(`entries[]`, `summary.siteCount`/`applicableSites`) and
`--format json|sarif|ndjson|github` for other machine outputs,
`--no-timing` for deterministic JSON (omits `elapsedMilliseconds`),
`--output-file <path>` to write a report, `--no-color`/`--color` to control
ANSI output, and `--workers <n>` to override parallelism.

Apply only safe machine-applicable fixes in place, then re-scan:

```bash
npx twlinter@latest --dry-run
npx twlinter@latest --fix
```

Review the diff after `--fix`: findings without a safe edit (`applicable`
false/absent) need a human decision, and `suggestions` are alternatives to
check before applying. `--force` allows overwriting read-only files.

When a rule reports nothing, `--doctor [--json]` and `--explain` show whether
it ran, was turned off, failed, or was skipped — for example
`shorthand-classes`, `suggestCanonicalClasses`, and `usedBlocklistedClass` are
skipped on Tailwind v3. `--print-config` prints the effective resolved config.

Suppress a specific finding with inline comments in any comment syntax
(`//`, `/* */`, `<!-- -->`, `{# #}`):

```tsx
// twlint-disable-next-line no-raw-colors
<div className="bg-[#fafafa]" />
<div className="p-[13px]" /> {/* twlint-disable-line no-magic-spacing */}
```

Block forms are `twlint-disable <rule>` and `twlint-enable <rule>`; omitting
rule ids covers every rule. Unknown rule ids in suppressions warn. Prefer
fixing over suppressing. For gradual adoption, `--baseline <path>` selects the
baseline file, `--suppress-all` writes `twlinter-baseline.json`,
`--prune-baseline` removes fixed entries, `--report-baselined` re-includes
them, and `--no-baseline` ignores the file.

The CLI cache is enabled by default (`--no-cache` disables it, `--cache-dir`
relocates it); `--changed`/`--staged` keep incremental scans small. `--daemon`
runs a warm stdio NDJSON server (`ping`, `lint`, `rules`, `doctor`, `shutdown`)
and `--mcp` runs an MCP stdio server with `twlinter_lint`,
`twlinter_rules`, and `twlinter_doctor`.

Complete when the scan is clean or every remaining finding has been fixed or
explained.

## Verify and hand off

Run the CLI to confirm it loads and reports, and separate configuration errors
(exit `2`, including unknown rule ids/invalid settings) from real lint findings
(exit `1`).

Tell the user:

- What was run, and which files changed.
- How to re-run the check (including `--root`/`--files` when relevant).
- Where the rule list lives:
  https://github.com/tinyfroggy/twlint#rules
