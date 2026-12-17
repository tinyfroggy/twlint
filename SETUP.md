# Set up twlinter

Install and run `twlinter` in the user's project. `twlinter` is zero-config:
there are no rules to choose and no config file to create. Keep the setup
small, and let the reported issues drive the work.

<!-- twlinter-published-version: 0.10.0 -->

> **Release status:** Published npm release: `0.10.0`. `npx twlinter@latest`
> currently resolves to 0.10.0; the repository `main` may describe unreleased
> changes ahead of npm (see `package.json` for the repository version). Pin
> `npx twlinter@0.10.0` when you need a known published version, or run the
> unreleased CLI from a checkout with `npm install && node dist/cli.js` (see
> the [README](./README.md)).

Start with the compact workflow contract in
[AGENT-QUICKSTART.md](./docs/AGENT-QUICKSTART.md). For reference details, read
these specific sections rather than the whole README:
[Compatibility](./README.md#compatibility), [Commands](./README.md#commands),
[Configuration](./README.md#configuration), [Suppressions](./README.md#suppressions),
[Rules](./README.md#rules), and
[Oxlint and ESLint plugin](./README.md#oxlint-and-eslint-plugin).

## Inspect the project

- Detect the package manager from the project metadata and lockfile.
- Confirm this is a Tailwind CSS v3 or v4 project:
  - v4: `tailwindcss` v4 is a dependency, and the CSS entry point imports
    Tailwind (`@import "tailwindcss"`).
  - v3: `tailwindcss` v3 is a dependency, with `tailwind.config.*` or the v3
    defaults when there is no config file.
- Note the source directories and the CSS entry point or config file.
  `twlinter` finds these on its own, or use `--root <dir>` when the project root
  is not the current directory.

If `tailwindcss` is older than v3 (or a version newer than v4 that twlinter
does not support), stop and tell the user that `twlinter` supports Tailwind
CSS v3 and v4.

## Run twlinter

Run it from the root of the project:

```bash
npx twlinter@latest
```

It prints a grouped report with source locations. The exit codes are:

- `0`: clean (or warnings within `--max-warnings`).
- `1`: findings, or pending `--dry-run` changes.
- `2`: usage/config/project error, skipped files, failed rules/fixes, empty
  scan, or unhealthy `--doctor`. Separate this from real lint findings.

Use machine-readable output when scripting or inspecting many findings:

```bash
twlinter --json
twlinter --root . --files "src/**/*.tsx"
git diff --name-only -z | xargs -0 twlinter --files
twlinter --changed
twlinter --staged
```

`--stdin` reads newline-separated paths; `--files` takes comma-separated paths
or globs. `--format agent|sarif|ndjson|github` is available (`agent` groups
diagnostics into one entry per class site with deduplicated safe edits and
`summary.siteCount`/`applicableSites`), `--no-timing` makes JSON
deterministic (omits `elapsedMilliseconds`), `--no-color` keeps terminal output
plain (`--color` forces it), and `--output-file <path>` writes the report to a
file. Use `--workers <n>` to override worker parallelism.

Fix the reported classes, then run it again until the project is clean. Use
`--dry-run` (`--diff`) to review planned edits before writing, then `--fix` to
apply safe machine-applicable fixes (`--force` allows read-only files). Review
the diff after `--fix`: findings without a safe replacement (`applicable`
false/absent) need a human decision.
Read `--explain` (which rules ran, were off, failed, or were skipped) and
`--doctor` when a rule reports nothing; `--print-config` shows the effective
resolved configuration. `shorthand-classes`, `suggestCanonicalClasses`, and
`usedBlocklistedClass` require Tailwind v4 and are skipped on v3;
`cssConflict` and `no-unknown-classes` run on both v3 and v4.

To suppress one finding without touching config, use an inline comment in any
comment syntax: `// twlint-disable-next-line no-raw-colors`,
`// twlint-disable-line no-magic-spacing`, or block comments
`twlint-disable <rule>` / `twlint-enable <rule>` (omit rule ids for all rules).
Unknown rule ids in directives warn. For gradual adoption, `--baseline <path>`
selects the baseline file, `--suppress-all` writes `twlinter-baseline.json`,
`--prune-baseline` removes fixed entries, `--report-baselined` includes them
again, and `--no-baseline` ignores the file.

The CLI enables its incremental cache by default; use `--no-cache` to disable
it or `--cache-dir <dir>` to relocate it. `--changed` and `--staged` keep
focused runs small. `--daemon` runs a warm stdio NDJSON server (`ping`, `lint`,
`rules`, `doctor`, `shutdown`) and `--mcp` runs a read-only-safe MCP stdio
server exposing `twlinter_lint`, `twlinter_rules`, and `twlinter_doctor`.

## Optional: run it as an Oxlint or ESLint plugin

The custom rules are also published as a plugin. Register it where the project
already lints UI files. For Oxlint, add it under `jsPlugins`:

```json
{
  "jsPlugins": ["twlinter"],
  "rules": {
    "twlinter/no-duplicate-utilities": "error",
    "twlinter/no-important-abuse": "warn"
  }
}
```

For ESLint, import the plugin and register it the same way. Use the package
manager that owns the lint config, and preserve existing rules, parsers, and
ignores.

Every rule has the same id in the CLI and the plugin, and can be turned on or
off in either. Suppression comments apply in both. The custom rules run
in-process in the plugin; the language-service rules (canonical classes,
shorthand, blocklist, CSS conflicts, unknown classes) need the Tailwind design
system and are delegated to the CLI. That delegation works where subprocesses
are allowed (Node/ESLint); hosted or embedded runtimes that block
`spawnSync` report nothing for those rules, so keep the CLI in CI or run
`twlinter --doctor` to see which rules can run. Set `TWLINTER_DELEGATE=0` to
disable delegation. On Tailwind v3, `suggestCanonicalClasses`,
`usedBlocklistedClass`, and `shorthand-classes` are skipped; the
`design-system-or-v3` checks and every custom rule still run.

## Optional: keep it in the project

- Add a script, for example `"lint:tailwind": "twlinter"`, to `package.json`
  after installing `twlinter` as a dev dependency.
- Add the command to CI so new classes are checked. The bundled GitHub action
  defaults to `version: latest`; pin an exact published version for
  reproducible results and pass args as a JSON array or one per line.
- Put this in `AGENTS.md`: after making changes, run `twlinter --json` and fix
  findings (check the exit code; `2` is a tool/config error).
- Configure rules only if the project needs to customize the plugin rules.

## Verify and hand off

Run the CLI (and the plugin, if configured) to confirm they load and report.
Separate configuration errors (exit `2`, including unknown rule ids or invalid
settings) from real lint findings (exit `1`).

Tell the user:

- What was run or installed, and which files changed.
- How to run the check, including any script or CI entry that was added, and
  whether to use the project root or `--root`.
- How to fix safely (`--dry-run`, then `--fix`), and how to explain skipped
  rules (`--explain`, `--doctor`).
- Where to read the [available rules](https://github.com/tinyfroggy/twlint#rules).
- That the plugin makes the custom rules optional to configure, and that the
  CLI remains the way to get the language-service checks.
