import { readFile } from "node:fs/promises";
import path from "node:path";

import { findFiles } from "./glob.js";
import { loadGitignoreLayer } from "./gitignore.js";

import { DEFAULT_CSS_ENTRY_PATTERNS, DEFAULT_IGNORE_PATTERNS } from "../constants.js";

const PREFERRED_CSS_ENTRY_NAMES = [
  "src/app.css",
  "app/globals.css",
  "src/globals.css",
  "styles/globals.css",
  "app.css",
  "global.css",
  "globals.css",
];

const TAILWIND_IMPORT_RE = /@import\s+(?:url\(\s*)?["']tailwindcss(?:\/[^"']*)?["']/;
const QUOTED_IMPORT_RE = /@import\s+(?:url\(\s*)?["']([^"']+)["']/g;
const UNQUOTED_URL_IMPORT_RE = /@import\s+url\(\s*([^)"'\s]+)\s*\)/g;

export type CssEntryOptions = {
  /** Explicit CSS entry path relative to `rootDir` (or absolute). */
  cssEntry?: string;
  /** Optional collection point for warnings about unreadable CSS candidates. */
  warnings?: string[];
  /** Already-discovered files from the same scan (avoids a second tree walk). */
  candidates?: string[];
};

type RankedCandidate = {
  file: string;
  rel: string;
  tier: number;
  depth: number;
  preferredIndex: number;
};

type CssFile = {
  file: string;
  rel: string;
  directTailwind: boolean;
  localImports: string[];
};

function rankCandidates(files: string[], rootDir: string): RankedCandidate[] {
  return files
    .map((file) => {
      const absolute = path.resolve(file);
      const rel = path.relative(rootDir, absolute).split(path.sep).join("/");
      const preferredIndex = PREFERRED_CSS_ENTRY_NAMES.indexOf(rel);
      return {
        file: absolute,
        rel,
        tier: preferredIndex >= 0 ? 0 : 1,
        depth: rel.split("/").filter(Boolean).length,
        preferredIndex,
      };
    })
    .sort(
      (a, b) =>
        a.tier - b.tier || a.depth - b.depth || (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0),
    );
}

function compareRank(a: RankedCandidate, b: RankedCandidate): number {
  return a.tier - b.tier || a.depth - b.depth;
}

function stripCssComments(css: string): string {
  let out = "";
  let i = 0;
  while (i < css.length) {
    const char = css[i]!;
    if (char === '"' || char === "'") {
      const start = i;
      i++;
      while (i < css.length) {
        if (css[i] === "\\") {
          i += 2;
          continue;
        }
        if (css[i] === char) {
          i++;
          break;
        }
        i++;
      }
      out += css.slice(start, i);
      continue;
    }
    if (char === "/" && css[i + 1] === "*") {
      i += 2;
      while (i < css.length && !(css[i] === "*" && css[i + 1] === "/")) {
        if (css[i] === "\n") out += "\n";
        i++;
      }
      i = Math.min(i + 2, css.length);
      continue;
    }
    out += char;
    i++;
  }
  return out;
}

function findLocalImports(
  file: string,
  rootDir: string,
  text: string,
  known: ReadonlySet<string>,
): string[] {
  const specifiers: string[] = [];
  for (const re of [QUOTED_IMPORT_RE, UNQUOTED_URL_IMPORT_RE]) {
    re.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = re.exec(text)) !== null) {
      const specifier = match[1];
      if (specifier) specifiers.push(specifier);
    }
  }

  const resolved: string[] = [];
  for (const rawSpecifier of specifiers) {
    const specifier = rawSpecifier.split(/[?#]/, 1)[0] ?? "";
    if (specifier.length === 0) continue;
    if (/^(?:[a-z]+:|\/\/)/i.test(specifier)) continue;
    if (specifier === "tailwindcss" || specifier.startsWith("tailwindcss/")) continue;

    const base = specifier.startsWith("/")
      ? path.resolve(rootDir, specifier.slice(1))
      : path.resolve(path.dirname(file), specifier);

    const candidates = [base, `${base}.css`, path.join(base, "index.css")];
    const target = candidates.find((candidate) => known.has(path.resolve(candidate)));
    if (target) resolved.push(path.resolve(target));
  }
  return resolved;
}

function missingEntryError(rootDir: string): Error {
  return new Error(
    `Could not find a Tailwind v4 CSS entry file. Make sure a CSS file imports tailwindcss. (Searched from ${rootDir})`,
  );
}

export async function resolveCssEntry(
  rootDir?: string,
  override?: string | CssEntryOptions,
): Promise<string> {
  const root = path.resolve(rootDir ?? process.cwd());
  const options: CssEntryOptions =
    typeof override === "object" && override !== null ? override : {};
  const explicit = typeof override === "string" ? override : options.cssEntry;
  const warnings = options.warnings;

  if (explicit !== undefined) {
    if (typeof explicit !== "string" || explicit.trim().length === 0) {
      throw new Error("Invalid Tailwind CSS entry override: expected a non-empty path.");
    }
    const resolved = path.resolve(root, explicit);
    try {
      await readFile(resolved, "utf8");
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      throw new Error(`Cannot read Tailwind CSS entry "${explicit}" (${resolved}): ${detail}`);
    }
    return resolved;
  }

  const providedCss = (options.candidates ?? []).filter(
    (file) => path.extname(file).toLowerCase() === ".css",
  );
  let candidates =
    providedCss.length > 0
      ? providedCss.map((file) => path.resolve(root, file))
      : await findFiles(DEFAULT_CSS_ENTRY_PATTERNS, {
          cwd: root,
          dot: false,
          ignore: DEFAULT_IGNORE_PATTERNS,
          loadIgnoreLayer: loadGitignoreLayer,
        });

  // Rank before reading so tiny preferred entries are considered first.
  const ranked = rankCandidates(candidates, root);
  const rankByFile = new Map(ranked.map((candidate) => [candidate.file, candidate]));
  const known = new Set(ranked.map((candidate) => candidate.file));
  const cssFiles = new Map<string, CssFile>();

  for (const candidate of ranked) {
    let text: string;
    try {
      text = await readFile(candidate.file, "utf8");
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      warnings?.push(
        `Skipping unreadable CSS candidate "${candidate.rel}" (${candidate.file}): ${detail}`,
      );
      continue;
    }
    const stripped = stripCssComments(text);
    cssFiles.set(candidate.file, {
      file: candidate.file,
      rel: candidate.rel,
      directTailwind: TAILWIND_IMPORT_RE.test(stripped),
      localImports: findLocalImports(candidate.file, root, stripped, known),
    });
  }

  const importedBy = new Set<string>();
  const importers = new Map<string, string[]>();
  for (const cssFile of cssFiles.values()) {
    for (const target of cssFile.localImports) {
      if (!cssFiles.has(target)) continue;
      importedBy.add(target);
      const list = importers.get(target) ?? [];
      list.push(cssFile.file);
      importers.set(target, list);
    }
  }

  // A root stylesheet transitively reaches a direct `@import "tailwindcss"`.
  // Traverse the reverse import graph so outer entries win over imported
  // partials/theme files that also import tailwindcss.
  const reachesTailwind = new Set<string>();
  const queue: string[] = [];
  for (const cssFile of cssFiles.values()) {
    if (cssFile.directTailwind) {
      reachesTailwind.add(cssFile.file);
      queue.push(cssFile.file);
    }
  }
  while (queue.length > 0) {
    const target = queue.shift()!;
    for (const importer of importers.get(target) ?? []) {
      if (reachesTailwind.has(importer)) continue;
      reachesTailwind.add(importer);
      queue.push(importer);
    }
  }

  let tailwindEntries = [...reachesTailwind].filter((file) => !importedBy.has(file));
  if (tailwindEntries.length === 0) {
    // Cyclic-only import graphs still need deterministic handling.
    tailwindEntries = [...reachesTailwind];
  }

  if (tailwindEntries.length === 0) {
    if (providedCss.length > 0) {
      candidates = await findFiles(DEFAULT_CSS_ENTRY_PATTERNS, {
        cwd: root,
        dot: false,
        ignore: DEFAULT_IGNORE_PATTERNS,
        loadIgnoreLayer: loadGitignoreLayer,
      });
      // Re-run with full candidates by recursive call without provided list.
      return resolveCssEntry(root, { ...options, candidates: undefined });
    }
    throw missingEntryError(root);
  }

  const rankedEntries = tailwindEntries
    .map((file) => rankByFile.get(file)!)
    .sort((a, b) => compareRank(a, b) || (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0));

  const best = rankedEntries[0]!;
  const tied = rankedEntries.filter((entry) => compareRank(entry, best) === 0);
  if (tied.length === 1) return best.file;

  const paths = tied.map((entry) => entry.rel).sort();
  throw new Error(
    `Multiple Tailwind v4 CSS entry files found:\n${paths.map((p) => `  ${p}`).join("\n")}\n\nCould not determine which one to use. Set \`cssEntry\` in twlinter config or run from a single package.`,
  );
}

export type CssEntryResolution = {
  cssEntry: string;
  warnings: string[];
};

/** Wrapper that returns CSS-entry resolution warnings instead of requiring a sink. */
export async function resolveCssEntryWithWarnings(
  rootDir?: string,
  override?: string | CssEntryOptions,
): Promise<CssEntryResolution> {
  const collected: string[] = [];
  const options: CssEntryOptions =
    typeof override === "string"
      ? { cssEntry: override, warnings: collected }
      : override
        ? { ...override, warnings: collected }
        : { warnings: collected };
  let cssEntry = "";
  try {
    cssEntry = await resolveCssEntry(rootDir, options);
  } finally {
    if (typeof override === "object" && override !== null && override.warnings) {
      override.warnings.push(...collected);
    }
  }
  return { cssEntry, warnings: collected };
}
