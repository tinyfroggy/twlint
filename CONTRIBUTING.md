# Contributing

## Setup

Requires Node.js 20 or newer (`engines.node >= 20`; CI tests Node 20, 22, and
24 with `npm ci --engine-strict`).

```bash
npm install
```

`prepare` installs Husky when a git checkout is present and builds `dist/`, so
both local development and git-based installs have a runnable CLI. Registry
publishing uses `prepack` to rebuild a clean `dist/`.

The project is fully open source. Contributions, experiments, and forks are all welcome.

## Common Commands

```bash
npm run dev -- --help
npm run dev -- . --json
npm run build
npm run test
npm run check
npm run verify:package
node scripts/verify-release.mjs pre
```

## Architecture

The CLI is a project scanner around Tailwind's language tooling plus a shared
rule engine used by the CLI, plugin, daemon, MCP server, and programmatic API.

```txt
src/
  cli.ts                         CLI entrypoint: argument parsing, command dispatch
  lint.ts                        Programmatic API (lintProject, config, reporters, types)
  daemon.ts                      Warm stdio NDJSON server
  mcp.ts                         Read-only-safe MCP stdio server
  plugin.ts                      ESLint/Oxlint plugin entrypoint
  constants.ts                   Default globs, ignore patterns, class-helper names
  types.ts                       Shared diagnostic and result types
  core/lint-project.ts           File discovery, worker/cache orchestration, result sorting
  core/validation-worker.ts      Parallel validation worker
  core/doctor.ts                 Project and rule status for --doctor and --rules
  core/apply-fixes.ts            Atomic --fix file writer, verification, and dry-run planning
  core/baseline.ts               Fingerprinted baseline read/write/apply
  core/cache.ts                  Persistent incremental cache helpers
  core/diff.ts                   Unified diff for --dry-run and JSON changes
  core/suppressions.ts           Inline twlint-disable comment handling and validation
  core/class-kind.ts             Class classification and edit distance
  core/shorthand-classes.ts      Design-system shorthand checks
  core/theme-tokens.ts           Declared color, spacing, and font-size tokens
  core/unknown-classes.ts        Unknown-class detection and spelling suggestions
  core/errors.ts, core/color.ts  Error taxonomy, exit/error helpers, ANSI/color policy
  core/git.ts                    --changed / --staged file collection
  rules/catalog.ts               Single source of truth for every rule
  rules/config.ts                Rule resolution, validation, per-file overrides, warnings
  rules/load-config.ts           Config file and package.json discovery
  rules/extension.ts             Programmatic custom-rule extension types
  rules/run.ts                   Per-file rule execution and capability gating
  custom-rules/index.ts          Registry/composition and public re-exports only
  custom-rules/rules/*.ts        Rule implementations by family
  custom-rules/helpers.ts        Exported diag/token/policy/theme/cache helpers
  custom-rules/types.ts          Rule option and check types
  custom-rules/cache.ts          Per-file memoized extraction cache
  custom-rules/utils.ts          Class parsing and source extraction
  custom-rules/js-sites.ts       JS/TS AST class sites in helpers and template literals
  custom-rules/color-data.ts     Color utility parsing tables
  custom-rules/color-values.ts   Color distance and nearest-token helpers
  custom-rules/deprecated-classes.ts  Tailwind v4 removed/renamed utilities
  discovery/                     Input, format relevance, CSS-entry, and Tailwind project resolution
  adapters/                      Tailwind language service, v3 state, design system
  reporters/                     Pretty, JSON, GitHub, SARIF, NDJSON, diff, and doctor renderers
  plugin/context-delegate.ts     Plugin-to-CLI bridge and project-context cache for design-system rules
scripts/
  action-run.mjs                 Composite GitHub action runner and arg parser
  verify-package.mjs             npm pack / .bin smoke checks
  verify-release.mjs             Release tag, npm dist-tag, action, and docs checks
docs/
  AGENT-QUICKSTART.md            Compact agent workflow contract
```

## Rule Flow

Custom rules should follow this flow:

1. Extract class-bearing sources with `classSites`/helpers in
   `custom-rules/helpers.ts` and `custom-rules/utils.ts`
   (`extractClassLists`, `extractHelperClassLists`,
   `extractElementsWithClasses`, `extractApplyBlocks`, `classSites`,
   `cacheFor`).
2. Parse class tokens with `parseToken`/`parseClassName` instead of
   hand-splitting variants; report exact token ranges via `tokenRangeAt`.
3. For element-aware rules, iterate `extractElementsWithClasses` and skip
   component tags.
4. Emit diagnostics with the exported `diag` helper from `helpers.ts`.
5. Implement the check in `src/custom-rules/rules/<family>.ts`, register it in
   `CUSTOM_RULES` in `src/custom-rules/index.ts`, and add its metadata to
   `RULE_CATALOG` in `src/rules/catalog.ts`.

Keep `src/custom-rules/index.ts` as registry/composition and public re-exports;
do not move rule implementations back into it. Per-file extraction is cached in
`custom-rules/cache.ts`; rules should resolve the shared cache (`cacheFor`) so
text is comment-stripped and JS/TS parsed once per file, not once per rule.

## Element-Aware Rules

Some rules depend on the element a class list sits on. `require-flex-for-flex-utilities`,
for example, needs a `flex` or `inline-flex` base to act on.

twlinter has no component registry, so it cannot know a component's base classes.
Element-aware rules therefore skip component tags and reason only about native
elements. `extractElementsWithClasses` marks component tags with
`ElementClassList.isComponent`; rules should `continue` on those.

Do not read shared state from mutable globals inside rules. Pass data through
`RuleContext`; workers receive the same context as the single-threaded path.

## Responsive Scope

Do not strip all variants for dependency rules.

Correct examples:

```tsx
<div className="flex sm:flex-row" />
<div className="sm:flex sm:flex-row flex-col" /> // base flex-col should warn
```

Use `ParsedClass.responsive` and `hasBaseInScope` when checking whether a dependency exists. Base display utilities apply to responsive utilities, but responsive display utilities do not apply backward to base utilities.

## Adding A Rule

1. Implement the rule in a focused module under `src/custom-rules/rules/` (for
   example `class-lists.ts`, `spacing.ts`, `colors.ts`, `layout.ts`,
   `markup.ts`) and export the check function.
2. Register the check in the `CUSTOM_RULES` registry in
   `src/custom-rules/index.ts`.
3. Add its metadata (id, description, default severity, type, capability,
   fixable/hasSuggestions/schema) to `RULE_CATALOG` in
   `src/rules/catalog.ts`. This is the single source of truth: the CLI only
   runs catalogued rules, and `src/plugin.ts` exposes each entry to
   ESLint/Oxlint automatically.
4. Add the rule id and options to `twlinter.schema.json`.
5. Add tests in `tests/custom-rules.test.ts` / the focused test file, cover
   the plugin adapter in `tests/plugin.test.ts` when the shape changes, and
   keep `tests/docs-consistency.test.ts` green (README rule tables must match
   the catalog).

For element-aware rules, prefer `extractElementsWithClasses` over raw regexes. It supports native tags, component tags, and JSX member tags such as `Dialog.Footer`.

## Testing Expectations

Behavior changes need focused tests. Cover:

1. The positive case that should be reported.
2. The near-miss that should stay clean.
3. Variant and responsive scope edge cases.
4. Component tags being skipped by element-aware rules.
5. Exact token locations and fix ranges when applicable.
6. Config/schema/runtime parity when adding config keys or options.

Contract tests that must stay green:

- `tests/docs-consistency.test.ts`: README/SETUP/SKILL/schema/action match
  the catalog, CLI help, and sample formats.
- `tests/action-config.test.ts`: action metadata, arg parsing, outputs.
- `tests/package-engines.test.ts`, `tests/package-pack.test.ts`: Node engine
  ranges, exports/files, packed `.bin/twlinter`.

Before opening a PR, run:

```bash
npm run check
```

## Pull Requests

1. Make the smallest correct change.
2. Add or update tests when behavior changes.
3. Add a changeset with `npx changeset` when the published package changes.
4. Run `npm run check` before opening a PR.
5. Include a short summary of the user-visible change and why it matters.

## Pre-commit Hooks

This repo uses Husky. After `npm install`, Git hooks are installed automatically through the `prepare` script (which also builds `dist/`).

Current pre-commit behavior:

```bash
npm run check
```

## Releases

Releases are manual, using [Changesets](https://github.com/changesets/changesets).
Nothing bumps the version or publishes to npm on its own; you run each step when
you decide to release.

1. Add a changeset in your PR:

   ```bash
   npx changeset
   ```

   Choose `patch`, `minor`, or `major`, and write a short summary. The changeset
   file is committed with the PR.

2. When you are ready to release, apply the pending changesets locally:

   ```bash
   npx changeset version
   ```

   This bumps `version` in `package.json` and updates `CHANGELOG.md`. Commit the
   result and merge it like any other change. Do not hand-edit the version or
   `CHANGELOG.md`.

3. Publish to npm from the updated `main`:

   ```bash
   npm login
   npm run release
   ```

   `npm run release` builds `dist/`, runs `changeset publish`, then runs
   `scripts/verify-release.mjs post`. To publish with provenance, set
   `NPM_CONFIG_PROVENANCE=true` and run it from a CI job that has
   `id-token: write` and a configured `NODE_AUTH_TOKEN`.

   The tag-triggered release workflow runs the same checks: it validates
   `v<version>` matches `package.json`, runs `npm run check`, runs
   `scripts/verify-release.mjs pre`, publishes with provenance, updates the
   published-version markers in `README.md`/`SETUP.md`/`skills/` (and commits
   them to `main`), then verifies `npm view twlinter@latest`, the published
   CLI version, and the published rule set with `scripts/verify-release.mjs
   post`.

Action version policy: `action.yml` defaults its `version` input to `latest`
so the action never points at an unpublished npm version. Pin an exact
released version in workflows for reproducibility; `scripts/verify-release.mjs
pre/post` rejects an exact action default that does not match `package.json`.
There is no manual action version bump needed each release. If you hardcode a
published version in docs, keep it only in the marked
`twlinter-published-version` lines so `update-docs` and the tests stay
consistent.

Preview a release locally at any time:

```bash
npm run check
npm run verify:package
```

`prepack` rebuilds a clean `dist/` directory so the published CLI matches `src/`.
