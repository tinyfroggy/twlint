import path from "node:path";
import { pathToFileURL } from "node:url";

import { TextDocument } from "../core/text-document.js";
import { errorMessage } from "../core/errors.js";

import { loadDesignSystem } from "./tailwind-design-system.js";
import { createV3ValidationState } from "./tailwind-v3-state.js";
import { createState, getDefaultTailwindSettings } from "./tailwind-language-service-api.js";
import { createClassKind, createV3ClassKind } from "../core/class-kind.js";
import { readDeclaredTheme } from "../core/theme-tokens.js";
import { DEFAULT_CLASS_FUNCTIONS } from "../constants.js";
import { runResolvedRules } from "../rules/run.js";
import { resolveConfig } from "../rules/config.js";
import { filterSuppressed } from "../core/suppressions.js";
import { formatDescriptorFor } from "../discovery/formats.js";

import type { ClassKind } from "../core/class-kind.js";
import { resolveInstalledTailwind } from "../discovery/resolve-tailwind-project.js";
import type { TailwindProject } from "../discovery/resolve-tailwind-project.js";
import type { CandidateInput, Diagnostic } from "../types.js";
import type { RuleRunContext, RunResult } from "../rules/run.js";
import type { TwlinterConfig } from "../rules/config.js";
import type { CustomRuleExtension } from "../rules/extension.js";

/** Project theme context handed to the custom rules. */
export type ThemeContext = {
  colors: ReadonlySet<string>;
  /** Pixels per spacing unit from `--spacing`, when the project overrides it. */
  spacingBase?: number;
  /** Font-size pixels to `--text-*` token names declared by the project. */
  fontSizes?: ReadonlyMap<number, string>;
  file?: string;
  /** Tailwind version of the active state (3 or 4). */
  tailwindVersion?: 3 | 4;
  /** Configured utility prefix without the trailing dash (e.g. `tw`). */
  prefix?: string;
  resolveColor?: (name: string) => string | null;
  classifyClass?: (className: string) => ClassKind;
};

export type ValidationState = {
  dependencyPaths: Set<string>;
  state: unknown;
  designSystem: unknown;
  theme: ThemeContext;
  tailwindVersion: 3 | 4;
  warnings: string[];
  rootDir: string;
  stylesheets: Map<string, string>;
};

export async function createValidationState(project: TailwindProject): Promise<ValidationState> {
  if (project.version === 3) {
    const { state, dependencyPaths, declaredColors, allColors } =
      await createV3ValidationState(project);

    const resolvedConfig = state?.config as { theme?: { colors?: unknown } } | undefined;
    void resolvedConfig;
    return {
      dependencyPaths,
      state,
      designSystem: undefined as unknown,
      tailwindVersion: 3,
      warnings: [],
      rootDir: project.rootDir,
      stylesheets: new Map(),
      theme: {
        colors: new Set(declaredColors.keys()),
        file: project.configPath ? path.relative(project.rootDir, project.configPath) : undefined,
        tailwindVersion: 3,
        resolveColor: (name) => declaredColors.get(name) ?? allColors.get(name) ?? null,
        classifyClass: createV3ClassKind(state),
      } satisfies ThemeContext,
    };
  }

  const loaded = await loadDesignSystem(project.cssEntry);
  const { dependencyPaths, designSystem, warnings } = loaded;
  const design = designSystem as Record<string, unknown>;
  if (typeof design.compile !== "function" && typeof design.candidatesToAst === "function") {
    const candidatesToAst = design.candidatesToAst as (classes: string[]) => unknown[];
    design.compile = (classes: string[]) => candidatesToAst.call(designSystem, classes);
  }
  if (typeof design.dependencies !== "function") {
    design.dependencies = () => dependencyPaths;
  }

  const invalidCandidates = design.invalidCandidates;
  const blocklist =
    invalidCandidates &&
    typeof (invalidCandidates as Iterable<unknown>)[Symbol.iterator] === "function"
      ? [...(invalidCandidates as Iterable<string>)]
      : [];

  const installed = resolveInstalledTailwind(project.rootDir);
  const version = installed?.major === 4 ? installed.version : "4.0.0";

  const settings = getDefaultTailwindSettings();

  // Harden class extraction: by default the language service only scans
  // `class`/`className` attributes. Registering common class-helper functions
  // lets it pull classes out of cva/clsx/cn/tv/... call sites, including
  // template-literal static segments and object keys, with no AST dependency.
  settings.tailwindCSS.classFunctions = [
    ...(settings.tailwindCSS.classFunctions ?? []),
    ...DEFAULT_CLASS_FUNCTIONS,
  ];

  const state = createState({
    v4: true,
    version,
    separator: ":",
    blocklist,
    designSystem: designSystem as never,
    editor: {
      folder: project.rootDir,
      getConfiguration: async () => settings,
      getDocumentSymbols: async () => [],
      readDirectory: async () => [],
    },
  });

  const declared = readDeclaredTheme(dependencyPaths, loaded.stylesheets);
  const prefix = readPrefix(dependencyPaths, loaded.stylesheets);

  return {
    dependencyPaths,
    state,
    designSystem,
    tailwindVersion: 4,
    warnings,
    rootDir: project.rootDir,
    stylesheets: loaded.stylesheets,
    theme: {
      colors: declared.colors,
      spacingBase: declared.scales.spacingBase,
      fontSizes: declared.scales.fontSizes,
      file: path.relative(project.rootDir, project.cssEntry),
      tailwindVersion: 4,
      ...(prefix ? { prefix } : {}),
      classifyClass: createClassKind(designSystem),
      resolveColor: createColorResolver(designSystem),
    } satisfies ThemeContext,
  };
}

/** Read `@theme { prefix(tw) }` / `@import "tailwindcss" prefix(tw)` from CSS. */
function readPrefix(dependencyPaths: Iterable<string>, stylesheets?: Map<string, string>): string {
  for (const file of dependencyPaths) {
    if (path.extname(file) !== ".css") continue;
    const css = stylesheets?.get(file);
    if (!css) continue;
    const match =
      /@theme\s*\{[^}]*?prefix\(\s*([a-z]+)\s*\)/s.exec(css) ??
      /\bprefix\(\s*([a-z]+)\s*\)/.exec(css);
    if (match?.[1]) return match[1];
  }
  return "";
}

/** Resolve a `--color-<name>` token through the design system, if it can. */
function createColorResolver(designSystem: unknown): (name: string) => string | null {
  const design = designSystem as { resolveThemeValue?: (key: string) => unknown } | undefined;
  if (!design || typeof design.resolveThemeValue !== "function") return () => null;

  const resolve = design.resolveThemeValue.bind(design);
  const cache = new Map<string, string | null>();

  return (name: string): string | null => {
    const cached = cache.get(name);
    if (cached !== undefined) return cached;

    let value: string | null = null;
    try {
      const resolved = resolve(`--color-${name}`);
      value = typeof resolved === "string" ? resolved : null;
    } catch {
      value = null;
    }
    cache.set(name, value);
    return value;
  };
}

export async function validateCandidate(
  state: ReturnType<typeof createState>,
  designSystem: unknown,
  candidate: CandidateInput,
  dependencyPaths?: Iterable<string>,
  theme?: ThemeContext,
  config?: TwlinterConfig,
  rootDir?: string,
  stylesheets?: Map<string, string>,
  customRules?: CustomRuleExtension[],
): Promise<Diagnostic[]> {
  const result = await validateCandidateWithResult(
    state,
    designSystem,
    candidate,
    dependencyPaths,
    theme,
    config,
    rootDir,
    stylesheets,
    customRules,
  );
  return result.diagnostics;
}

/** Like `validateCandidate`, but also reports which rules ran or were skipped. */
export async function validateCandidateWithResult(
  state: ReturnType<typeof createState>,
  designSystem: unknown,
  candidate: CandidateInput,
  dependencyPaths?: Iterable<string>,
  theme?: ThemeContext,
  config?: TwlinterConfig,
  rootDir?: string,
  stylesheets?: Map<string, string>,
  customRules?: CustomRuleExtension[],
): Promise<RunResult> {
  const document = TextDocument.create(
    pathToFileURL(candidate.file).href,
    detectLanguageId(candidate.file),
    1,
    candidate.text,
  );
  const resolvedRootDir = rootDir ?? inferRootDir(candidate.file, theme);

  const context: RuleRunContext = {
    file: candidate.file,
    rootDir: resolvedRootDir,
    text: candidate.text,
    document,
    state,
    designSystem,
    dependencyPaths,
    theme,
    tailwindVersion: state?.v4 === false ? 3 : 4,
    stylesheets,
    customRules,
  };

  const result = await runResolvedRules(context, resolveConfig(config), config);
  const filtered = filterSuppressed(result.diagnostics, candidate.text);
  const suppressedCount = result.diagnostics.length - filtered.length;
  return {
    ...result,
    diagnostics: filtered,
    ...(suppressedCount > 0 ? { suppressedCount } : {}),
  };
}

function inferRootDir(file: string, theme?: ThemeContext): string {
  // When callers pass a project-relative file (the common case) the process
  // cwd is the root; explicit rootDir is carried by ThemeContext.file or by
  // callers that wrap this function. Keep fallback deterministic.
  if (theme?.file) {
    const resolved = path.resolve(process.cwd(), theme.file);
    const parts = resolved.split(path.sep);
    // `theme.file` is relative to rootDir; derive rootDir by walking up the
    // same number of segments as the relative path has.
    const depth = theme.file.split(/[\\/]/).filter(Boolean).length;
    if (depth > 0) return parts.slice(0, -depth).join(path.sep) || path.sep;
  }
  if (path.isAbsolute(file)) return process.cwd();
  return process.cwd();
}

function detectLanguageId(file: string): string {
  return formatDescriptorFor(file)?.languageId ?? "plaintext";
}

export function describeStateError(error: unknown): string {
  return errorMessage(error);
}
