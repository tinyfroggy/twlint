# AGENTS.md

Instructions for coding agents working in this repository.

`twlinter` is a zero-config Tailwind CSS linter. It scans projects and reports
non-canonical classes, and it also publishes the custom rules as an
Oxlint/ESLint plugin and a programmatic API (`src/lint.ts`).

## Commands

```bash
npm install            # install dependencies; prepare installs Husky and builds dist
npm ci --engine-strict # CI install for the minimum supported Node (>=20)
npm run dev            # run the source CLI with tsx
npm run check          # typecheck + lint + format check + tests
npm run build          # compile to dist/
npm run test           # vitest, once
npm run verify:package # npm pack smoke: file list and .bin/twlinter entry point
node scripts/verify-release.mjs pre  # release metadata/tag/docs consistency
```

Run `npm run check` before finishing any change. It must pass. CI also runs
`npm run build` and the package smoke check on Node 20, 22, and 24 with
`--engine-strict`.

## Rules for changes

- Keep the CLI zero-config. Do not add a required config file.
- A behavior change needs a test. See `tests/`.
- Adding a rule:
  - implement the check in a focused module under `src/custom-rules/rules/`
    (or a new family module) and export it;
  - register it in `CUSTOM_RULES` in `src/custom-rules/index.ts` (composition
    and re-exports only);
  - add its metadata (id, description, default severity, capability, fixable/
    hasSuggestions/schema) to `src/rules/catalog.ts`;
  - update `twlinter.schema.json` rule properties;
  - add tests (rule behavior, token locations, docs/catalog consistency).
    The CLI and plugin pick it up automatically from the catalog.
- Prefer the exported helpers in `src/custom-rules/helpers.ts` (`diag`,
  `parseToken`, `buildToken`, policy helpers, `classSites`) and
  `src/custom-rules/utils.ts` over ad-hoc parsing. Use the per-file extraction
  cache in `src/custom-rules/cache.ts` (`cacheFor`/`createRuleExtractionCache`)
  instead of re-parsing text per rule.
- Do not bump `version` or edit `CHANGELOG.md` by hand. Releases use
  [Changesets](./.changeset/README.md); add a changeset with `npx changeset`.
- Keep docs and release metadata consistent: `docs/AGENT-QUICKSTART.md`,
  `README.md`, `SETUP.md`, `skills/install-twlinter/SKILL.md`, `action.yml`,
  and `twlinter.schema.json`. The contract tests
  `tests/docs-consistency.test.ts`, `tests/action-config.test.ts`, and
  `tests/package-*.test.ts` enforce this. Do not hardcode an unpublished
  version in `action.yml`; it defaults to `latest` and accepts a pinned exact
  version input.
- Keep `engines.node` at `>=20` in sync with production dependency engines
  (checked by `tests/package-engines.test.ts`).

## Docs

- [docs/AGENT-QUICKSTART.md](./docs/AGENT-QUICKSTART.md) — compact workflow
  contract for agents (JSON schema, exit codes, fix safety, suppressions).
- [README.md](./README.md) — usage, rules, configuration, plugin, API.
- [SETUP.md](./SETUP.md) — the agent-facing setup prompt.
- [CONTRIBUTING.md](./CONTRIBUTING.md) — architecture, rule flow, tests,
  releases.
