import path from "node:path";
import { pathToFileURL } from "node:url";

import { TextDocument } from "../core/text-document.js";

import { loadDesignSystem } from "./tailwind-design-system.js";
import { createV3ValidationState } from "./tailwind-v3-state.js";
import { createState, getDefaultTailwindSettings } from "./tailwind-language-service-api.js";
import { createClassKind, createV3ClassKind } from "../core/class-kind.js";
import { readDeclaredTheme } from "../core/theme-tokens.js";
import { DEFAULT_CLASS_FUNCTIONS } from "../constants.js";
import { runResolvedRules } from "../rules/run.js";
import { resolveConfig } from "../rules/config.js";

import type { ClassKind } from "../core/class-kind.js";
import { resolveInstalledTailwind } from "../discovery/resolve-tailwind-project.js";
import type { TailwindProject } from "../discovery/resolve-tailwind-project.js";
import type { CandidateInput, Diagnostic } from "../types.js";
import type { RuleRunContext, RunResult } from "../rules/run.js";
import type { TwlinterConfig } from "../rules/config.js";

/** Project theme context handed to the custom rules. */
export type ThemeContext = {
  colors: ReadonlySet<string>;
  /** Pixels per spacing unit from `--spacing`, when the project overrides it. */
  spacingBase?: number;
  /** Font-size pixels to `--text-*` token names declared by the project. */
  fontSizes?: ReadonlyMap<number, string>;
  file?: string;
  resolveColor?: (name: string) => string | null;
  classifyClass?: (className: string) => ClassKind;
};

export async function createValidationState(project: TailwindProject) {
  if (project.version === 3) {
    const { state, dependencyPaths, declaredColors, allColors } =
      await createV3ValidationState(project);

    return {
      dependencyPaths,
      state,
      designSystem: undefined as unknown,
      theme: {
        colors: new Set(declaredColors.keys()),
        file: project.configPath ? path.relative(process.cwd(), project.configPath) : undefined,
        resolveColor: (name) => declaredColors.get(name) ?? allColors.get(name) ?? null,
        classifyClass: createV3ClassKind(state),
      } satisfies ThemeContext,
    };
  }

  const { dependencyPaths, designSystem } = await loadDesignSystem(project.cssEntry);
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
      folder: process.cwd(),
      getConfiguration: async () => settings,
      getDocumentSymbols: async () => [],
      readDirectory: async () => [],
    },
  });

  const declared = readDeclaredTheme(dependencyPaths);

  return {
    dependencyPaths,
    state,
    designSystem,
    theme: {
      colors: declared.colors,
      spacingBase: declared.scales.spacingBase,
      fontSizes: declared.scales.fontSizes,
      file: path.relative(process.cwd(), project.cssEntry),
      classifyClass: createClassKind(designSystem),
      resolveColor: createColorResolver(designSystem),
    } satisfies ThemeContext,
  };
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
): Promise<Diagnostic[]> {
  const result = await validateCandidateWithResult(
    state,
    designSystem,
    candidate,
    dependencyPaths,
    theme,
    config,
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
): Promise<RunResult> {
  const document = TextDocument.create(
    pathToFileURL(candidate.file).href,
    detectLanguageId(candidate.file),
    1,
    candidate.text,
  );

  const context: RuleRunContext = {
    file: candidate.file,
    text: candidate.text,
    document,
    state,
    designSystem,
    dependencyPaths,
    theme,
    tailwindVersion: state?.v4 === false ? 3 : 4,
  };

  return runResolvedRules(context, resolveConfig(config));
}

function detectLanguageId(file: string): string {
  switch (path.extname(file)) {
    case ".css":
      return "css";
    case ".html":
      return "html";
    case ".js":
    case ".mjs":
    case ".cjs":
      return "javascript";
    case ".jsx":
      return "javascriptreact";
    case ".ts":
      return "typescript";
    case ".tsx":
      return "typescriptreact";
    case ".vue":
      return "vue";
    case ".svelte":
      return "svelte";
    case ".astro":
      return "astro";
    case ".mdx":
      return "mdx";
    default:
      return "plaintext";
  }
}
