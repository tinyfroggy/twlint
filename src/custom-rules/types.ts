import type { Diagnostic } from "../types.js";
import type { ClassKind } from "../core/class-kind.js";
import type { RuleExtractionCache } from "./cache.js";

/** A component-scoped exception, matched against the JSX tag name. */
export type NoRawColorsContract = {
  /** Regular expression the component name must match, e.g. `^Badge$`. */
  pattern: string;
  allow?: string[];
  deny?: string[];
  message?: string;
};

/** User-facing `no-raw-colors` configuration, mirroring shadcn's rule. */
export type NoRawColorsPolicy = {
  /** Class patterns that are allowed, e.g. `["*-amber-100"]`. */
  allow?: string[];
  /** Class patterns that are always reported, taking precedence over `allow`. */
  deny?: string[];
  /** Replaces the built-in message. Supports `{{className}}`, `{{file}}`, `{{tokens}}`, `{{suggestions}}`. */
  message?: string;
  /** Scan every string literal, not just recognized class sites. */
  scanAllStrings?: boolean;
  /** Component-scoped allow/deny/message, matched on the JSX tag name. */
  contracts?: NoRawColorsContract[];
  /** Extra functions whose arguments are class lists, e.g. `["customMerge"]`. */
  mergeFunctions?: string[];
  /** Extra functions whose object values are class lists, e.g. `["myVariants"]`. */
  variantFunctions?: string[];
};

export type ClassPolicy = {
  /** Class patterns that this rule leaves alone, e.g. `["bg-[url(*)]"]`. */
  allow?: string[];
  /** Class patterns that are always reported, taking precedence over `allow`. */
  deny?: string[];
  /** Replaces the built-in message. Supports `{{className}}` and `{{file}}`. */
  message?: string;
};

export type CustomRuleOptions = {
  tailwindVersion?: 3 | 4;
  /**
   * Color token names (`--color-<name>`) the project declares. When present,
   * a palette class matching a declared token is allowed, and the rule can
   * point at the project's own colors. Supplied by the CLI; absent in the
   * plugin, which has no project context.
   */
  themeColors?: ReadonlySet<string>;
  /** Pixels per spacing unit from the project's `--spacing` token. */
  spacingBase?: number;
  /** Font-size pixels to `--text-*` token names declared by the project. */
  fontSizes?: ReadonlyMap<number, string>;
  /** Theme stylesheet, shown in messages so agents know where to add a token. */
  themeFile?: string;
  /** Class prefix configured by the project, e.g. `tw` for `prefix(tw)`. */
  prefix?: string;
  /** Project root used to render diagnostic paths relative to the scanned project. */
  rootDir?: string;
  /** Resolve a color token name to a CSS color, e.g. `red-500` -> `oklch(...)`. */
  resolveColor?: (name: string) => string | null;
  /** Classify a class as a color utility, another utility, or an unknown color. */
  classifyClass?: (className: string) => ClassKind;
  /** User configuration for the `no-raw-colors` rule. */
  noRawColors?: NoRawColorsPolicy;
  /** User configuration for the `no-arbitrary-values` rule. */
  noArbitraryValues?: ClassPolicy;
  /** User configuration for the `no-restricted-classes` rule. */
  noRestrictedClasses?: ClassPolicy;
  /** Optional shared per-file extraction cache (wired by the runner). */
  cache?: RuleExtractionCache;
};

export type RuleCheck = (
  text: string,
  filePath: string,
  options?: CustomRuleOptions,
) => Diagnostic[];
