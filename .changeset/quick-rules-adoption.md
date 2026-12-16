---
"twlinter": minor
---

Add eleven rules and adoption features: v4 migration rules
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
