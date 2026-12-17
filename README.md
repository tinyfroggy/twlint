# twlinter

**The Tailwind CSS linter that finds every non-canonical class and tells you
exactly what to replace it with.**

```text
h-[350px]                                      →  h-87.5
text-sm leading-5                              →  text-sm/5
overflow-hidden text-ellipsis whitespace-nowrap →  truncate
```

Zero config. Tailwind v3 + v4. CLI + programmatic API + ESLint/Oxlint plugin.

```bash
npx twlinter@latest
```

<!-- twlinter-published-version: 0.10.0 -->

> **Release status:** Published npm release: `0.10.0`. `npx twlinter@latest`
> currently resolves to 0.10.0; the repository's `main` branch and this README
> may describe unreleased changes ahead of npm (see `package.json` for the
> repository version). Until those changes are published, pin a known
> published version such as `npx twlinter@0.10.0` for agent workflows, or run
> the unreleased CLI from a checkout with `npm install && node dist/cli.js`
> (or `npm run dev -- ...`). See [Development](#development). The release
> workflow verifies npm dist-tags and updates this note after publishing.

[![npm version](https://img.shields.io/npm/v/twlinter?style=flat&colorA=000000&colorB=0f766e)](https://www.npmjs.com/package/twlinter)
[![npm downloads](https://img.shields.io/npm/dt/twlinter?style=flat&colorA=000000&colorB=0f766e)](https://www.npmjs.com/package/twlinter)
[![Socket Security](https://socket.dev/api/badge/npm/package/twlinter)](https://socket.dev/npm/package/twlinter)
[![license](https://img.shields.io/npm/l/twlinter?style=flat&colorA=000000&colorB=0f766e)](./LICENSE)
[![skills.sh](https://skills.sh/b/tinyfroggy/twlint)](https://skills.sh/tinyfroggy/twlint)

![twlinter scanning a file, reporting non-canonical classes, and applying --fix](./assets/twlinter-demo.gif)

[Watch the full-quality video (MP4)](./assets/twlinter-demo.mp4)

> Repository: [`twlint`](https://github.com/tinyfroggy/twlint) · npm package:
> [`twlinter`](https://www.npmjs.com/package/twlinter) · CLI: `twlinter`

## Install with an agent skill

```bash
npx skills add tinyfroggy/twlint --skill install-twlinter
```

Then ask your coding agent to set up twlinter in the current repository. The
skill inspects the project, detects the Tailwind version, runs the scan, and
fixes the reported classes. For the compact workflow contract, see
[AGENT-QUICKSTART.md](./docs/AGENT-QUICKSTART.md); for the prompt-only path,
see [For coding agents](#for-coding-agents).

## Why twlinter?

Tailwind has many ways to write the same thing. twlinter finds the
non-canonical ones, reports each with a source location, and names the exact
replacement — then can apply the fixes in place.

### Canonical classes

```text
h-[350px]  →  h-87.5
```

Classes with a simpler form on the theme scale are rewritten as the canonical
utility.

### Shorthand

```text
overflow-hidden text-ellipsis whitespace-nowrap  →  truncate
```

Class lists that collapse to fewer utilities are reported as one suggestion.

### Design tokens

```text
bg-[#121212]  →  bg-background
bg-pink-500   →  bg-primary
```

Raw hex values and built-in palette colors are flagged in favor of the theme
tokens the project actually declares.

### Unknown classes

```text
rounded-huge  →  did you mean `rounded-full`?
```

Classes Tailwind cannot generate are reported with a spelling suggestion, so
silent no-op CSS does not ship.

### Duplicates, conflicts, and magic values

```text
p-4 p-4            →  p-4
block hidden       →  pick one
top-[-5px]         →  -top-[5px]
w-[13px]           →  w-3.25
```

### Auto-fix

Every fixable finding can be written back to your files:

```bash
npx twlinter@latest --fix
```

`--fix` applies only machine-applicable edits, converges to a fixpoint, and
verifies each file before writing it atomically. Use `--dry-run` (or `--diff`)
to review the planned unified diff without touching files.

### The same rules in your editor

Every rule ships as an ESLint/Oxlint plugin, so the checks run in your editor
and in CI, not just on the command line. See
[the plugin](#oxlint-and-eslint-plugin).

## Compatibility

twlinter detects the Tailwind version from your installed `tailwindcss`
package. On v3 it reads `tailwind.config.*` (or the v3 defaults); on v4 it
reads the CSS entry that imports `tailwindcss`.

| Check                     | Tailwind v3 | Tailwind v4 |
| ------------------------- | :---------: | :---------: |
| Custom rules (22, text)   |     ✅      |     ✅      |
| `no-unknown-classes`      |     ✅      |     ✅      |
| `cssConflict`             |     ✅      |     ✅      |
| `suggestCanonicalClasses` |      —      |     ✅      |
| `usedBlocklistedClass`    |      —      |     ✅      |
| `shorthand-classes`       |      —      |     ✅      |

`no-unknown-classes` and `cssConflict` use the v3 JIT context on v3 and the v4
design system on v4. The other language-service checks require the Tailwind v4
design system and are reported as skipped on v3 (visible via `--doctor` and
`--explain`).

## Table of contents

- [Quickstart](#quickstart)
- [Install with an agent skill](#install-with-an-agent-skill)
- [Usage](#usage)
- [Commands](#commands)
- [Exit codes](#exit-codes)
- [Configuration](#configuration)
- [Baseline](#baseline)
- [Suppressions](#suppressions)
- [Rules](#rules)
- [How rules run](#how-rules-run)
- [Programmatic API](#programmatic-api)
- [Oxlint and ESLint plugin](#oxlint-and-eslint-plugin)
- [Output](#output)
- [Continuous integration](#continuous-integration)
- [For coding agents](#for-coding-agents)
- [Credits](#credits)
- [Development](#development)

## Quickstart

Run it from the root of your project (or pass `--root <dir>`):

```bash
npx twlinter@latest
```

Once installed, [choose your rules](#rules) or leave the defaults. Prefer to
wire it up by hand? See [Usage](#usage) and the
[plugin](#oxlint-and-eslint-plugin).

## Usage

That command scans the current project and prints the default terminal report.
For the same report as structured JSON:

```bash
npx twlinter@latest --json
```

For problems with a concrete replacement, apply the fixes in place (each file
is written atomically):

```bash
npx twlinter@latest --fix
```

Scan specific files, changed files, or a different project root:

```bash
npx twlinter --root ./apps/web --files "src/**/*.tsx"
npx twlinter --changed
npx twlinter --staged
git ls-files "*.tsx" | npx twlinter --stdin
```

Machine-readable output formats are `json`, `agent`, `github`, `sarif`, and
`ndjson`; `--format` defaults to `pretty`. Use `--no-color` (or a non-TTY
stream) for plain output, and `--no-timing` when you need deterministic JSON
(it omits `elapsedMilliseconds`).

## Commands

Every command exits with the documented [exit code](#exit-codes) and prints the
same result in `pretty`, `json`, `agent`, `github`, `sarif`, or `ndjson` output
where supported.

| Command                           | What it does                                                                           |
| --------------------------------- | -------------------------------------------------------------------------------------- |
| `twlinter [path...]`              | Scan the default paths or the given file/directory paths.                              |
| `twlinter --root <dir>`           | Set an explicit project root independent of the current working directory.             |
| `twlinter --files <list>`         | Scan explicit file paths/globs (comma-separated, repeatable). `--files -` reads stdin. |
| `twlinter --stdin`                | Read newline-separated file paths from stdin.                                          |
| `twlinter --changed`              | Scan files changed in git (working tree plus untracked files).                         |
| `twlinter --staged`               | Scan staged git files.                                                                 |
| `twlinter --json`                 | Print the report as JSON (same as `--format json`).                                    |
| `twlinter --format <fmt>`         | Choose `pretty`, `json`, `agent`, `github`, `sarif`, or `ndjson`.                      |
| `twlinter --output-file <path>`   | Write the report to a file instead of stdout.                                          |
| `twlinter --no-color` / `--color` | Disable/force ANSI color (auto-off when stdout is not a TTY).                          |
| `twlinter --no-timing`            | Omit volatile timing from output for deterministic reports.                            |
| `twlinter --quiet`                | Hide warnings from output; they are still counted and fail the run.                    |
| `twlinter --max-warnings <n>`     | Fail when more than `n` warnings are reported (`-1` allows any).                       |
| `twlinter --fix`                  | Apply safe machine-applicable fixes, then re-scan to a fixpoint.                       |
| `twlinter --dry-run`              | Show planned fixes as a diff without writing any file (`--diff` is an alias).          |
| `twlinter --force`                | Allow `--fix` to overwrite read-only files.                                            |
| `twlinter --baseline <path>`      | Use a baseline file (default `twlinter-baseline.json`).                                |
| `twlinter --suppress-all`         | Write current findings to the baseline and suppress them.                              |
| `twlinter --prune-baseline`       | Remove stale entries from the baseline file.                                           |
| `twlinter --report-baselined`     | Include baselined findings in output and the exit code.                                |
| `twlinter --no-baseline`          | Ignore any baseline file.                                                              |
| `twlinter --cache` / `--no-cache` | Enable/disable the persistent incremental cache (CLI default: on, except fix/dry-run). |
| `twlinter --cache-dir <dir>`      | Override the cache directory.                                                          |
| `twlinter --workers <n>`          | Worker override (`1` runs in-process; default sized by work).                          |
| `twlinter --doctor`               | Report the detected project and which rules can run.                                   |
| `twlinter --rules`                | List every rule, its capability, and default severity (`--format json` for metadata).  |
| `twlinter --daemon`               | Run a warm stdio NDJSON server that reuses state/cache.                                |
| `twlinter --mcp`                  | Run an MCP stdio server (fix opt-in).                                                 |
| `twlinter --rule <id>`            | With `--rules`, show metadata for one rule.                                            |
| `twlinter --explain`              | Add which rules ran, were off, failed, or were skipped to the report.                  |
| `twlinter --print-config`         | Print the effective resolved configuration as JSON.                                    |
| `twlinter --include-file-list`    | Include the relative scanned file list as `files` in JSON output (plugin delegation).  |
| `twlinter --config <path>`        | Use a specific config file.                                                            |
| `twlinter --no-config`            | Ignore any config file and use rule defaults.                                          |
| `twlinter --all`                  | Run every rule, ignoring config (used by the plugin).                                  |
| `twlinter --help`, `-h`           | Show help.                                                                             |
| `twlinter --version`, `-v`        | Show the version.                                                                      |

`--rules --format json` returns a metadata payload with `schemaVersion`,
`toolVersion`, and `rules[]` (`id`, `description`, `type`, `defaultSeverity`,
`severity`, `capability`, `fixable`, `hasSuggestions`, `optionsSchema`,
`docsUrl`); add `--rule <id>` to show one rule.

`--dry-run` computes the same fixes as `--fix` and prints them as a unified
diff, so you can review a cleanup before applying it. By default twlinter exits
with code `1` for any finding; `--max-warnings <n>` switches warnings to
ESLint's threshold, and `--quiet` hides warnings from output while still
counting them for the exit code.

`--doctor` is the "what's missing" view: it prints the Tailwind version and CSS
entry, how many theme colors were read, matched file counts, and a per-rule
status — `active`, `off`, `not-run`, or `skipped` with the reason. `--explain`
does the same for a real scan and adds an `explain` array to JSON reports; in
pretty output it appends a rule report. Neither writes to stderr, so stdout
stays machine-readable.

```text
$ twlinter --doctor
twlinter doctor

Project        .
Tailwind       v4.3.3   entry: src/app.css
Files          matched 18, scanned ?
Design system  loaded   theme colors: 42   dependencies: 5
Theme file     src/app.css

  no-raw-colors              text                 active
  no-unknown-classes         design-system-or-v3  active
  suggestCanonicalClasses    design-system        active
  usedBlocklistedClass       design-system        active
  shorthand-classes          design-system        active
```

The `--doctor --json` report has `schemaVersion`, `ok`, `rootDir`, `tailwind`
(`version`, `major`, `entry`), `designSystem` (`loaded`, `v3`, `themeColors`,
`dependencies`, `themeFile`, `error`), `files` (`matchedFiles`, optional
`scannedFiles`), `theme` when a theme was read (`colors`, `colorValues`,
`spacingBase`, `fontSizes`, `prefix`, `file`), `rules` (each with `id`,
`description`, `capability`, `severity`, `defaultSeverity`, `status`, and
optional `reason`), `warnings`, and optional `errors`. Doctor exits `0` when
`ok` is true and `2` when the project setup is unhealthy.

## Exit codes

| Exit code | Meaning                                                                                                                                                                                                    |
| --------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `0`       | Clean run: no diagnostics (or warnings within `--max-warnings`), doctor healthy, or metadata commands succeeded.                                                                                           |
| `1`       | Findings (`error` or default-strict warnings), pending `--dry-run` changes, or the `--max-warnings` threshold was exceeded.                                                                                |
| `2`       | Usage, config, or project error; invalid/unknown rule configuration; partial or unsafe run (skipped files, failed rules, failed fixes); empty scan with no matched/scanned files; or `--doctor` unhealthy. |

`--quiet` hides warnings from the output but they still count toward the exit
code. Config problems (unknown rule ids, invalid settings/options, malformed
JSON) are reported in `errors` and exit `2`; they are never silently ignored.
When stdout is `--json` and an error occurs, twlinter prints a JSON error
envelope (`schemaVersion`, `toolVersion`, `root`, `status: "error"`, `error:
{ code, message }`, `errors`, `diagnostics`) and exits `2`.

## Configuration

twlinter is zero-config: with no config file every rule runs at its default
severity. To change that, add `twlinter.config.json`, `.twlintrc.json`,
`.twlintrc`, `twlinter.json`, or a `twlinter` key in `package.json` (checked in
that order):

```json
{
  "rules": {
    "no-magic-spacing": "off",
    "no-raw-colors": ["error", { "allow": ["*-amber-100"] }],
    "no-unknown-classes": "warn"
  }
}
```

A rule accepts `"off" | "warn" | "error"`, `false` to disable, `true` to
enable at the rule's catalog default severity (`warn` for opt-in rules), or
`["warn" | "error", options]`. Rules you omit keep their default; set `"off"`
to disable one. The same ids are used by the
[plugin](#oxlint-and-eslint-plugin), so `"no-magic-spacing": "off"` and
`"twlinter/no-magic-spacing": "off"` mean the same thing. Invalid settings,
unknown rule ids, and invalid options are configuration errors; the CLI
reports them and exits `2`.

The config file also accepts these fields:

| Field        | Type       | What it does                                                                                     |
| ------------ | ---------- | ------------------------------------------------------------------------------------------------ |
| `files`      | `string[]` | Glob patterns to scan instead of the defaults.                                                   |
| `ignore`     | `string[]` | Extra glob patterns to skip, on top of built-in ignores and `.gitignore` files.                  |
| `cssEntry`   | `string`   | Explicit Tailwind v4 CSS entry file, relative to the project root.                               |
| `extensions` | `string[]` | File extensions used to build discovery patterns when `files` is omitted, e.g. `["tsx", "php"]`. |
| `overrides`  | `object[]` | Per-glob rule overrides, each `{ "files": string[], "rules": {...} }`.                           |
| `$schema`    | `string`   | Optional JSON Schema URL; ignored at runtime.                                                    |

Editor autocomplete and validation come from the bundled schema:

```json
{
  "$schema": "./node_modules/twlinter/twlinter.schema.json",
  "rules": { "no-raw-colors": "error" }
}
```

Different parts of a project can use different rules with `overrides`. Every
matching entry is merged over `rules`, in declaration order; invalid override
settings are reported as config errors and cannot silently replace a valid base
setting:

```json
{
  "rules": { "no-raw-colors": "warn" },
  "overrides": [
    { "files": ["**/*.test.tsx"], "rules": { "no-raw-colors": "off" } },
    {
      "files": ["src/legacy/**"],
      "rules": { "no-restricted-classes": ["error", { "deny": ["bg-red-*"] }] }
    }
  ]
}
```

Use `twlinter --print-config [--format json]` to print the effective resolved
configuration (root, config path, per-rule severity/options/capability, and
overrides) without scanning files.

`--daemon` runs a warm stdio NDJSON server that reuses validation state and
the cache: send one JSON object per line with `{ "id", "method", "params" }`
where `method` is `ping`, `lint`, `rules`, `doctor`, or `shutdown`. `--mcp`
runs an MCP stdio JSON-RPC server (fix opt-in) exposing the tools
`twlinter_lint`, `twlinter_rules`, and `twlinter_doctor` (`fix: true` must be
passed explicitly to `twlinter_lint` to write files).

## Baseline

For incremental adoption, store existing findings in a baseline file keyed by
file, rule id, and a fingerprint of file + rule + message + occurrence index
(independent of line numbers). Baselined findings are excluded from diagnostics
and the exit code unless `--report-baselined` is passed:

```bash
twlinter --suppress-all                 # write twlinter-baseline.json and suppress current findings
twlinter --baseline ./config/twlint-baseline.json --prune-baseline
twlinter --report-baselined             # include baselined findings again
twlinter --no-baseline                  # ignore any baseline file
```

The default baseline path is `twlinter-baseline.json` in the project root. A
`twlinter-baseline.json` file that exists is loaded automatically unless
`--no-baseline` is passed. Moving unrelated lines keeps entries suppressed;
fixed entries can be removed with `--prune-baseline`; new findings still fail.
Baseline writes are reported in warnings, and `summary.baselinedCount` appears
in JSON reports when entries were suppressed.

## Suppressions

To silence one finding without touching the config, use an inline comment. The
directives are `twlint-disable`, `twlint-enable`, `twlint-disable-line`, and
`twlint-disable-next-line`; omit rule ids to cover every rule:

```tsx
// twlint-disable-next-line no-raw-colors
<div className="bg-[#fafafa]" />

<div className="p-[13px]" /> {/* twlint-disable-line no-magic-spacing */}
```

The directives also work in block comments (`/* */`), HTML/JSX comments
(`<!-- -->`), and template comments (`{# #}`), and can list several rule ids
separated by commas or spaces. `twlint-disable` and `twlint-enable` apply from
their line onward; `disable-line` applies to the current line and
`disable-next-line` to the next line. The same suppressions apply in the
plugin, including delegated language-service diagnostics, and
`summary.suppressedCount` appears in JSON reports when findings were
suppressed.

An unknown rule id in a directive is reported as a warning (with the file and
line), and an invalid config severity or rule id is called out as a config
error instead of being ignored:

```text
twlinter: Unknown rule "no-magic-spcing". Did you mean "no-magic-spacing"?
twlinter: Invalid setting for rule "no-raw-colors". Use "off", "warn", "error", false, or ["warn"|"error", options].
```

## Rules

twlinter has two groups of rules. Every rule is registered with the same id in
both the CLI and the [Oxlint/ESLint plugin](#oxlint-and-eslint-plugin), and can
be turned on or off in either. The custom rules check the file text; the
language-service rules need Tailwind's design system, which the plugin reaches
by delegating to the CLI when available (see the
[plugin](#oxlint-and-eslint-plugin) notes).

### Custom rules

Every custom rule is on (`warn`) by default except four opt-in rules:
`no-arbitrary-values`, `no-restricted-classes`, `prefer-logical-properties`,
and `no-inline-styles`. Enable those explicitly in config when your project
wants them.

| Rule                                    | Default | Fixable      | What it catches                                                           |
| --------------------------------------- | ------- | ------------ | ------------------------------------------------------------------------- |
| `no-duplicate-utilities`                | `warn`  | —            | Disallow the same utility appearing more than once in one class list.     |
| `prefer-truncate-shorthand`             | `warn`  | —            | Prefer the `truncate` shorthand over its three component utilities.       |
| `no-important-abuse`                    | `warn`  | —            | Disallow stacking many `!` important utilities in one class list.         |
| `no-sr-only-display-conflict`           | `warn`  | —            | Disallow `sr-only` combined with a display utility that overrides it.     |
| `consistent-negative-arbitrary-values`  | `warn`  | —            | Prefer the `-utility-[value]` form over a negative value in brackets.     |
| `require-flex-for-flex-utilities`       | `warn`  | —            | Require `flex` or `inline-flex` for flex direction and wrap utilities.    |
| `prefer-theme-scale`                    | `warn`  | —            | Prefer Tailwind spacing scale and font-size tokens over arbitrary values. |
| `no-magic-spacing`                      | `warn`  | —            | Disallow arbitrary spacing values that land off the spacing scale.        |
| `detect-conflicts-in-template-literals` | `warn`  | —            | Disallow duplicate utilities across parts of a template literal.          |
| `prefer-design-tokens`                  | `warn`  | `code`       | Prefer theme color tokens over raw hex colors in arbitrary values.        |
| `no-raw-colors`                         | `warn`  | `code`       | Disallow raw Tailwind palette colors in classes and color attributes.     |
| `no-deprecated-classes`                 | `warn`  | `code`       | Disallow utilities removed or deprecated in Tailwind CSS v4.              |
| `prefer-shorthand-spacing`              | `warn`  | `code`       | Prefer `p-4` over `px-4 py-4` and other collapsible utility pairs.        |
| `prefer-slash-opacity`                  | `warn`  | `code`       | Prefer `bg-black/50` over the removed `bg-opacity-*` utilities.           |
| `require-static-classes`                | `warn`  | —            | Disallow class lists built by string concatenation or interpolation.      |
| `no-arbitrary-values`                   | `off`   | —            | Disallow arbitrary values such as `p-[13px]` unless explicitly allowed.   |
| `prefer-logical-properties`             | `off`   | `code`       | Prefer logical properties such as `ms-4` over `ml-4` for RTL support.     |
| `no-inline-styles`                      | `off`   | —            | Disallow inline `style` attributes in favor of Tailwind utilities.        |
| `no-unnecessary-whitespace`             | `warn`  | `whitespace` | Disallow repeated or trailing whitespace inside class lists.              |
| `enforce-important-position`            | `warn`  | `code`       | Enforce the v4 trailing `!` important modifier position.                  |
| `enforce-variable-syntax`               | `warn`  | `code`       | Prefer the v4 `(--var)` shorthand over `[var(--var)]`.                    |
| `no-restricted-classes`                 | `off`   | —            | Disallow classes listed in the project's `deny` policy.                   |

### Language-service rules

The CLI also runs Tailwind's language service, which needs the design system
(or the v3 JIT context for the two rules marked `design-system-or-v3`):

| Rule                      | Capability            | Fixable | What it catches                                                       |
| ------------------------- | --------------------- | ------- | --------------------------------------------------------------------- |
| `suggestCanonicalClasses` | `design-system`       | `code`  | Suggest canonical class forms, e.g. `w-[350px]` -> `w-87.5`.          |
| `cssConflict`             | `design-system-or-v3` | —       | Disallow conflicting utilities such as `block` and `hidden`.          |
| `usedBlocklistedClass`    | `design-system`       | —       | Disallow classes blocked by the Tailwind configuration.               |
| `shorthand-classes`       | `design-system`       | —       | Suggest class lists that collapse to fewer utilities.                 |
| `no-unknown-classes`      | `design-system-or-v3` | —       | Disallow classes Tailwind cannot generate, with spelling suggestions. |

## How rules run

### Version support

See the [compatibility table](#compatibility) for the summary.

- **Every custom rule** runs on Tailwind v3 and v4.
- `no-deprecated-classes`, `prefer-slash-opacity`, and `enforce-variable-syntax`
  describe v4 changes, so they report nothing on v3. `prefer-shorthand-spacing`
  skips the v4-only `size-*` shorthand on v3.
- `cssConflict` and `no-unknown-classes` run on both v3 and v4.
- `suggestCanonicalClasses`, `usedBlocklistedClass`, and `shorthand-classes`
  require the v4 design system and are skipped on v3; `--doctor` and `--explain`
  report them with that reason.
- On v3, the spacing-scale rules only suggest class names that exist on the v3
  scale. The plugin resolves project context (v3/v4 and theme) through the CLI
  when delegation is available and otherwise falls back to v4 defaults.

### Where classes are found

Discovery skips the paths listed in the project's `.gitignore` files (including
nested `.gitignore` files) in addition to common dependency and build
directories. Use `files`/`ignore` or `extensions` in config when a project uses
non-default file types.

Text rules read class attributes and helper calls in `cn`, `clsx`, `cx`,
`classnames`, `classNames`, `cva`, `tv`, `twMerge`, `twJoin`, and `tw`.
`no-unknown-classes` reads classes on elements and in class helpers (`cn`,
`clsx`, `cx`, `classnames`, `classNames`, `twMerge`, `twJoin`, `tw`); it
deliberately skips `cva`/`tv` variant objects because their keys and values mix
variant names with classes. It accepts Tailwind utilities, `@utility` names,
and plain class selectors from the theme's CSS import graph, and reports
anything else with a spelling suggestion when one is close. Rules that can
rewrite a class use the same extraction for JS/TS files, and commented-out
markup is never linted. JS/TS files are parsed with an AST, so HTML inside plain
string or template literals is not treated as Tailwind markup.

### Theme awareness

The CLI reads the project's declared `--color-*` tokens and passes them to
`no-raw-colors`. It also reads `--spacing` and `--text-*`, so spacing and
font-size suggestions follow the project's own scale instead of assuming a
4px unit and Tailwind's default sizes.

- A palette color the theme overrides is allowed, and the message can name the
  project's colors.
- With a readable theme, `no-raw-colors` also suggests the nearest theme color,
  reports undeclared color tokens such as `bg-brand` with spelling corrections,
  and names the nearest token for literal SVG colors.
- Undeclared color tokens are reported by `no-raw-colors` rather than
  `no-unknown-classes`, which keeps its suggestion for typos of other
  utilities.
- The plugin resolves the project context via the delegated CLI (`--doctor`);
  when delegation is disabled or unavailable, it falls back to the built-in
  palette and v4 defaults.

`no-arbitrary-values` and `no-restricted-classes` share a class policy:
`allow`/`deny` glob patterns and a custom `message` with `{{className}}` and
`{{file}}`. `deny` takes precedence over `allow`, and both rules are off by
default; enable them per project:

```json
{
  "rules": {
    "no-arbitrary-values": ["error", { "allow": ["grid-cols-[*]"] }],
    "no-restricted-classes": ["error", { "deny": ["bg-red-*"] }]
  }
}
```

## Programmatic API

Import the linter without spawning the CLI. The package exports the plugin at
`.` (backwards compatible) and `./plugin`, the linting API at `./lint`, and
`package.json`:

```ts
import { lintProject, loadConfig, resolveConfig, renderJson } from "twlinter/lint";

const result = await lintProject({
  rootDir: "/path/to/project", // all relative paths resolve against rootDir, never process.cwd()
  files: ["src/**/*.tsx"],
  cache: false, // programmatic default; cache is opt-in
  deterministic: true, // omit volatile timing
});
const report = renderJson(result, { rootDir: result.rootDir });
```

`lintProject` accepts `rootDir`, `files`, `changed`, `staged`, `config`,
`configPath`, `noConfig`, `fix`, `dryRun`, `force`, `cache`, `cacheDir`,
`workers`, `baselinePath`, `suppressAll`, `pruneBaseline`, `includeBaselined`,
`noBaseline`, `maxPasses`, `deterministic`, `signal`, `cleanupTemp`, and
`customRules` (trusted programmatic rule extensions; the CLI config never
executes local modules implicitly). The module also exports `loadConfig`,
`resolveConfig`, `validateConfig`,
`validateRuleOptions`, `runDoctor`, `listRules`, `RULE_CATALOG`, `RULE_IDS`,
`isRuleId`, `ruleMeta`, baseline helpers (`loadBaseline`, `writeBaseline`,
`applyBaseline`, `baselineEntriesFor`), suppression helpers, and reporters
(`renderJson`, `renderAgent`, `renderPretty`, `renderGithub`, `renderSarif`,
`renderNdjson`).

## Oxlint and ESLint plugin

Every rule is published as an ESLint/Oxlint-compatible plugin rule. Install it
and register it under `jsPlugins`:

```bash
npm install -D twlinter oxlint
```

```json
{
  "jsPlugins": ["twlinter"],
  "rules": {
    "twlinter/no-duplicate-utilities": "error",
    "twlinter/no-important-abuse": "warn",
    "twlinter/no-unknown-classes": "error"
  }
}
```

For ESLint, import the plugin and register it the same way:

```js
import twlinter from "twlinter";

export default [
  {
    plugins: { twlinter },
    rules: {
      "twlinter/no-duplicate-utilities": "error",
    },
  },
];
```

Rule ids match the `rule` field in the CLI report (`no-magic-spacing`,
`prefer-theme-scale`, and so on). `twlint-disable` comments suppress plugin
diagnostics too.

### Language-service rules in the plugin

The custom rules run entirely in-process. The language-service rules need the
compiled Tailwind design system, which is asynchronous — ESLint/Oxlint rules are
synchronous. The plugin bridges this by running the twlinter CLI in the same
project root, answer-caching findings per file mtime/size and config
fingerprint, and refreshing changed files with a single-file CLI run. Text rules
also receive the project's v3/v4 and theme context from a cached `--doctor`
probe.

That bridge needs to spawn a subprocess, which some hosts block:

- **Node / ESLint**: works.
- **Hosts that block subprocesses** (some embedded Oxlint runtimes): delegated
  language-service rules report nothing from the plugin; enable them via the
  CLI (`twlinter --json`) or by running twlinter in CI.
- Set `TWLINTER_DELEGATE=0` to disable delegation and context lookup entirely.

`no-raw-colors` accepts `allow` and `deny` class patterns, a custom `message`
(placeholders `{{className}}`, `{{file}}`, `{{tokens}}`, `{{suggestions}}`),
`scanAllStrings`, extra `mergeFunctions`/`variantFunctions`, and component
`contracts`. `deny` takes precedence over `allow`. It is fixable, so
`oxlint --fix` can apply the replacement:

```json
{
  "jsPlugins": ["twlinter"],
  "rules": {
    "twlinter/no-raw-colors": [
      "error",
      {
        "allow": ["*-amber-100"],
        "contracts": [{ "pattern": "^Badge$", "allow": ["*-amber-500"] }]
      }
    ]
  }
}
```

## Output

The default report groups findings and includes their source locations:

```text
  ⚠ The class `h-[350px]` can be written as `h-87.5`
    src/app.tsx:12

Found 1 warning. Scanned 18 files in 45ms.
```

`--json` prints a schema-versioned report (illustrative shape; optional fields
such as `skippedFiles`, `warnings`, `errors`, `changes`, `pendingChanges`,
`appliedFixes`, `cache`, `explain`, `suppressedCount`, `baselinedCount`, and optional `files` (`--include-file-list`)
appear when relevant):

```json
{
  "schemaVersion": 1,
  "toolVersion": "0.9.0",
  "root": "/repo",
  "status": "warnings",
  "summary": {
    "matchedFiles": 18,
    "scannedFiles": 18,
    "elapsedMilliseconds": 45,
    "errorCount": 0,
    "warningCount": 1,
    "suppressedCount": 0,
    "baselinedCount": 0,
    "skippedFileCount": 0,
    "failedRuleCount": 0,
    "pendingChangeCount": 0
  },
  "rules": {
    "ran": ["no-raw-colors", "suggestCanonicalClasses"],
    "skipped": [],
    "failed": []
  },
  "changes": [],
  "pendingChanges": 0,
  "appliedFixes": [],
  "skippedFiles": [],
  "warnings": [],
  "errors": [],
  "cache": { "enabled": true, "hits": 17, "misses": 1, "invalidated": 0 },
  "explain": [],
  "diagnostics": [
    {
      "file": "src/app.tsx",
      "line": 12,
      "column": 8,
      "endLine": 12,
      "endColumn": 18,
      "severity": "warning",
      "rule": "suggestCanonicalClasses",
      "message": "The class `h-[350px]` can be written as `h-87.5`",
      "source": "tw",
      "fix": { "range": [123, 132], "text": "h-87.5" },
      "edits": [],
      "applicable": true,
      "suggestions": ["h-87.5"]
    }
  ]
}
```

Each diagnostic carries `file`, `line`, `column` (1-based), optional
`endLine`/`endColumn`, `severity` (`error` or `warning`), `rule`, `message`,
`source`, and when available `fix`/`edits` (UTF-16 ranges plus replacement
text), `applicable` (whether a safe automatic edit exists), `suggestions`, and
`data`. `summary` contains `matchedFiles`, `scannedFiles`,
`elapsedMilliseconds` (omitted entirely when `--no-timing` is passed),
`errorCount`, `warningCount`, and optional counts such as `hiddenWarningCount`,
`totalWarningCount`, `suppressedCount`, `baselinedCount`, `skippedFileCount`,
`failedRuleCount`, and `pendingChangeCount`. `rules` lists `ran`, `skipped`
(with reasons), and optional `failed` rules. Top-level optional fields include
`changes` (unified diffs for `--dry-run`/`--fix`), `pendingChanges`,
`appliedFixes`, `skippedFiles`, `warnings`, `errors`, `cache`, and `explain`.
`--format ndjson` emits one diagnostic record per line followed by a summary
record; `--format sarif` emits SARIF 2.1.0.

`--format agent` is the compact agent-oriented report: one entry per class
site/range instead of one per diagnostic. Its payload has `schemaVersion`,
`toolVersion`, `root`, `status`, `summary` (`matchedFiles`, `scannedFiles`,
`errorCount`, `warningCount`, `siteCount`, `applicableSites`, plus optional
`skippedFileCount`, `suppressedCount`, `baselinedCount`, `pendingChangeCount`),
`entries[]` (each with `file`, `line`, `column`, optional `endLine`/`endColumn`,
`severity`, `applicable`, deduplicated `edits`, and grouped `issues[]` with
`rule`, `message`, optional `fix`/`suggestions`), and optional `warnings`, `errors`, `skippedFiles`, and `changes`.
When multiple rules report the same site, their messages and deduplicated safe
edits are grouped into one entry, which cuts token usage for agents while
keeping the full JSON report available with `--format json`.

## Continuous integration

Run the CLI in a workflow. It exits with code `0` when clean, `1` when it
finds issues, and `2` on errors:

```yaml
- uses: actions/setup-node@v4
  with:
    node-version: 20
- run: npx twlinter@latest
```

`--format github` turns each finding into a workflow annotation on the pull
request, and `--max-warnings` lets a branch tolerate a known warning budget:

```yaml
- run: npx twlinter@latest --format github --max-warnings 0
```

Or use the bundled action. It defaults to `version: latest` so it works as
soon as a release is published; pin an exact released version (for example
`0.10.0` today, or the current package version after publishing) for
reproducible CI. The action sets up Node 20 by default (`node-version` input),
writes a job summary, and exposes outputs `exit-code`, `status`, `error-count`,
`warning-count`, `diagnostic-count`, and `output-file`:

```yaml
- uses: tinyfroggy/twlint@main
  with:
    version: latest
    args: '["--format", "github"]'
```

The `args` input accepts a JSON array of strings, one argument per line, or a
single line with quoted arguments, so paths containing spaces stay intact.

## For coding agents

Read the compact workflow contract in
[AGENT-QUICKSTART.md](./docs/AGENT-QUICKSTART.md) before scanning. The bundled
skill and [SETUP.md](./SETUP.md) follow the same contract:

```bash
npx skills add tinyfroggy/twlint --skill install-twlinter
```

```text
Read https://github.com/tinyfroggy/twlint/blob/main/SETUP.md
and set up twlinter in this project.
```

## Credits

twlinter stands on other people's work.

- The canonical-class, shorthand, blocklist, and CSS-conflict checks run on the
  [Tailwind CSS language service](https://github.com/tailwindlabs/tailwindcss/tree/main/packages/tailwindcss-language-service)
  (`@tailwindcss/language-service`).
- `no-raw-colors` and `no-unknown-classes` are inspired by
  [@shadcn/lint](https://github.com/shadcn-ui/lint).
- The v4 migration rules and policy options are inspired by
  [eslint-plugin-better-tailwindcss](https://github.com/schoero/eslint-plugin-better-tailwindcss),
  [oxlint-tailwindcss](https://github.com/sergioazoc/oxlint-tailwindcss), and
  [tailwind-lint](https://github.com/ph1p/tailwind-lint).
- The idea of a deterministic, agent-first, zero-config linter is inspired by
  [React Doctor](https://github.com/millionco/react-doctor).

## Development

Requires Node.js 20 or newer (`engines.node >= 20`; CI runs the test matrix on
Node 20, 22, and 24 with `npm ci --engine-strict`).

```bash
npm install
npm run check
```

`prepare` installs Husky when a git checkout is present and builds `dist/`, so
both registry installs and git-based installs expose the CLI. `prepack` rebuilds
a clean `dist/` for publishing.

Run the source CLI locally with:

```bash
npm run dev
npm run dev -- --json
```

Build the publishable package with `npm run build`. Verify the packed file list
and the `.bin/twlinter` entry point with:

```bash
npm run verify:package
```

Releases are manual, using [Changesets](https://github.com/changesets/changesets):
add a changeset in a PR, then run the version and publish steps yourself when
you want to ship. The release workflow verifies the tag, action default, and
npm dist-tag/version and records the published version in docs. Run
`node scripts/verify-release.mjs pre` before publishing and
`node scripts/verify-release.mjs post` after. See
[CONTRIBUTING.md](./CONTRIBUTING.md).

twlinter is open source under the MIT license.
