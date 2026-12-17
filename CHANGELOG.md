# twlinter

## 0.10.0

### Minor Changes

- 1136a92: Agent-native remediation: add the `twlint-disable` suppression and baseline
  workflow, structured schema v1 reports (including compact `--format agent`),
  `--root`/`--files`/`--stdin`/`--changed`/`--staged` input modes, persistent
  incremental cache controls, `--daemon`/`--mcp` servers, and the `twlinter/lint`
  programmatic API with custom rule extensions. Harden config validation, schema
  coverage, exit-code/error contracts, packaging, the GitHub action, and
  release/doc consistency checks.

## 0.9.0

### Minor Changes

- 5963ed1: Add eleven rules and adoption features: v4 migration rules
  (`no-deprecated-classes`, `prefer-slash-opacity`, `enforce-variable-syntax`),
  shorthand and policy rules (`prefer-shorthand-spacing`,
  `require-static-classes`, `no-arbitrary-values`, `no-restricted-classes`), and
  `prefer-logical-properties`, `no-inline-styles`, `no-unnecessary-whitespace`,
  `enforce-important-position`. Add `--dry-run`/`--diff`, `--format github`,
  `--max-warnings`, `--quiet`, inline `twlint-disable` comments, per-glob
  `overrides`, a bundled JSON schema, and project `--spacing`/`--text-*`
  awareness. Respect the project's root `.gitignore` during discovery, skip
  HTML inside JS/TS string literals, and only autofix literal SVG/JSX color
  attributes when a theme token is available.

## 0.8.3

### Patch Changes

- Fix `cssConflict` silently failing on Tailwind CSS v4 by attaching `compile` (via `candidatesToAst`) and `dependencies` to the loaded v4 design system, and wire v4 `invalidCandidates` into `state.blocklist` so `usedBlocklistedClass` works on v4.
- Surface rule runtime exceptions in `skippedRules`, `--explain`, `--doctor` (via a lightweight health probe), and the ESLint/Oxlint plugin instead of silently swallowing errors.
- Mark `suggestCanonicalClasses` and `usedBlocklistedClass` as v4-only (`design-system`) so `--doctor` and scans accurately report them as skipped on Tailwind v3 projects.
- Fix `shorthand-classes` message formatting when canonicalization only removes classes (`Remove \`...\``instead of a dangling`Replace \`...\` with `).

## 0.8.2

### Patch Changes

- Publish with npm provenance through the trusted GitHub Actions publisher.

## 0.8.1

### Patch Changes

- 4318eda: Reduce dependencies from six to three and harden the supply chain: replace `fast-glob` with internal file discovery, replace `vscode-languageserver-textdocument` with an internal `TextDocument`, and drop the direct `@babel/types` dependency. Pin patched `postcss`, `postcss-selector-parser`, and `source-map-js` versions via `overrides`, add npm provenance publishing, automated dependency updates, and a Socket Security badge.

## 0.8.0

### Minor Changes

- fa12945: Warn about unknown or invalid rule ids in the CLI config, with a "did you mean"
  suggestion, and write `--fix` changes atomically (temp file + rename).

## 0.7.0

### Minor Changes

- c8d85bd: Unify every rule behind a shared registry with on/off and severity config for
  both the CLI and the Oxlint/ESLint plugin, add `twlinter --doctor`, `--explain`,
  and `--rules`, and expose all rules through the plugin.
