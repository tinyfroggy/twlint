import { readFileSync } from "node:fs";
import path from "node:path";

const NODE_MODULES_SEGMENT = `${path.sep}node_modules${path.sep}`;

const COLOR_DECLARATION_RE = /^\s*--color-([\w-]+|\*)\s*:\s*([\s\S]+?)\s*$/;

/**
 * Theme color token names (`--color-<name>`) declared by the project's own
 * CSS. Defaults shipped inside packages are ignored: Tailwind's palette lives
 * in `node_modules/tailwindcss/theme.css`, so counting it would let every raw
 * palette color pass.
 */
export function readDeclaredColorTokens(
  dependencyPaths: Iterable<string>,
  contents?: Map<string, string>,
): Set<string> {
  const tokens = new Set<string>();

  for (const filePath of dependencyPaths) {
    if (!filePath.endsWith(".css")) continue;
    if (filePath.includes(NODE_MODULES_SEGMENT)) continue;

    let css: string;
    try {
      css = contents?.get(filePath) ?? readFileSync(filePath, "utf8");
    } catch {
      continue;
    }

    applyColorDeclarations(css, tokens);
  }

  return tokens;
}

/**
 * Scan `@theme` blocks for `--color-*` declarations. Declarations are applied
 * in source order so `initial` resets work like the CSS cascade.
 */
function applyColorDeclarations(css: string, tokens: Set<string>): void {
  walkThemeDeclarations(css, (statement) => recordColorDeclaration(statement, tokens));
}

/** Remove CSS comments, leaving quoted strings (which may contain `/*`) intact. */
function stripCssComments(css: string): string {
  let out = "";
  let start = 0;

  for (let i = 0; i < css.length; i++) {
    const char = css[i];
    if (char === '"' || char === "'") {
      i = skipCssString(css, i) - 1;
      continue;
    }
    if (char === "/" && css[i + 1] === "*") {
      out += css.slice(start, i);
      i += 2;
      while (i < css.length && !(css[i] === "*" && css[i + 1] === "/")) i++;
      i++;
      start = i + 1;
    }
  }

  return out + css.slice(start);
}

/** Index just past the CSS string starting at `start`. */
function skipCssString(css: string, start: number): number {
  const quote = css[start];
  let i = start + 1;
  while (i < css.length) {
    if (css[i] === "\\") {
      i += 2;
      continue;
    }
    if (css[i] === quote) return i + 1;
    i++;
  }
  return css.length;
}

/** Walk each declaration inside an `@theme` block, in source order. */
function walkThemeDeclarations(css: string, visit: (statement: string) => void): void {
  const stripped = stripCssComments(css);
  const themeStack: boolean[] = [];
  let statementStart = 0;
  let parenDepth = 0;
  let bracketDepth = 0;

  for (let i = 0; i < stripped.length; i++) {
    const char = stripped[i];

    if (char === '"' || char === "'") {
      i = skipCssString(stripped, i) - 1;
      continue;
    }
    if (char === "(") {
      parenDepth++;
      continue;
    }
    if (char === ")") {
      if (parenDepth > 0) parenDepth--;
      continue;
    }
    if (char === "[") {
      bracketDepth++;
      continue;
    }
    if (char === "]") {
      if (bracketDepth > 0) bracketDepth--;
      continue;
    }
    if (parenDepth > 0 || bracketDepth > 0) continue;

    if (char === "{") {
      const prelude = stripped.slice(statementStart, i).trim();
      const parentIsTheme = themeStack.at(-1) ?? false;
      themeStack.push(parentIsTheme || /^@theme\b/.test(prelude));
      statementStart = i + 1;
      continue;
    }

    if (char === "}" || char === ";") {
      if (themeStack.at(-1) ?? false) {
        visit(stripped.slice(statementStart, i));
      }
      if (char === "}") themeStack.pop();
      statementStart = i + 1;
    }
  }
}

function recordColorDeclaration(statement: string, tokens: Set<string>): void {
  const match = COLOR_DECLARATION_RE.exec(statement);
  if (!match) return;

  const name = match[1];
  const reset = match[2].trim() === "initial";

  if (name === "*") {
    if (reset) tokens.clear();
    return;
  }

  if (reset) {
    tokens.delete(name);
  } else {
    tokens.add(name);
  }
}

/**
 * Non-color theme scales that rules compare arbitrary values against, read from
 * the project's own `@theme` blocks.
 */
export type ThemeScaleTokens = {
  /** Pixels per spacing unit, from `--spacing` (Tailwind's default is 4px). */
  spacingBase?: number;
  /** Font-size pixels mapped to their `--text-*` token name. */
  fontSizes: Map<number, string>;
};

const SCALE_DECLARATION_RE = /^\s*--([\w-]+)\s*:\s*([\s\S]+?)\s*$/;
const LENGTH_RE = /^(\d+(?:\.\d+)?)(px|rem)$/;

/** Convert a CSS length to pixels, or `null` for anything else. */
function lengthToPixels(value: string): number | null {
  const match = LENGTH_RE.exec(value.trim());
  if (!match) return null;
  const amount = Number(match[1]);
  return match[2] === "rem" ? amount * 16 : amount;
}

/**
 * Read `--spacing` and `--text-*` from the project's own CSS. Package defaults
 * are ignored for the same reason as colors: Tailwind ships them, so reading
 * them would only restate the built-in scale.
 */
export function readDeclaredScaleTokens(
  dependencyPaths: Iterable<string>,
  contents?: Map<string, string>,
): ThemeScaleTokens {
  const scales: ThemeScaleTokens = { fontSizes: new Map() };

  for (const filePath of dependencyPaths) {
    if (!filePath.endsWith(".css")) continue;
    if (filePath.includes(NODE_MODULES_SEGMENT)) continue;

    let css: string;
    try {
      css = contents?.get(filePath) ?? readFileSync(filePath, "utf8");
    } catch {
      continue;
    }

    walkThemeDeclarations(css, (statement) => recordScaleDeclaration(statement, scales));
  }

  return scales;
}

function recordScaleDeclaration(statement: string, scales: ThemeScaleTokens): void {
  const match = SCALE_DECLARATION_RE.exec(statement);
  if (!match) return;

  const name = match[1];
  const rawValue = match[2].trim();
  const reset = rawValue === "initial";

  if (name === "spacing") {
    if (reset) {
      delete scales.spacingBase;
      return;
    }
    const pixels = lengthToPixels(rawValue);
    if (pixels !== null && pixels > 0) scales.spacingBase = pixels;
    return;
  }

  if (!name.startsWith("text-")) return;
  const token = name.slice("text-".length);
  if (!token) return;

  if (reset) {
    for (const [pixels, existing] of scales.fontSizes) {
      if (existing === token) scales.fontSizes.delete(pixels);
    }
    return;
  }

  // `--text-sm: 0.875rem/1.25rem` pairs a size with a line height.
  const size = rawValue.split("/")[0] ?? rawValue;
  const pixels = lengthToPixels(size);
  if (pixels !== null) scales.fontSizes.set(pixels, token);
}

/**
 * Read every theme token the custom rules compare against in one pass:
 * color names plus the spacing and font-size scales.
 */
export function readDeclaredTheme(
  dependencyPaths: Iterable<string>,
  contents?: Map<string, string>,
): {
  colors: Set<string>;
  scales: ThemeScaleTokens;
} {
  const colors = new Set<string>();
  const scales: ThemeScaleTokens = { fontSizes: new Map() };

  for (const filePath of dependencyPaths) {
    if (!filePath.endsWith(".css")) continue;
    if (filePath.includes(NODE_MODULES_SEGMENT)) continue;

    let css: string;
    try {
      css = contents?.get(filePath) ?? readFileSync(filePath, "utf8");
    } catch {
      continue;
    }

    applyColorDeclarations(css, colors);
    walkThemeDeclarations(css, (statement) => recordScaleDeclaration(statement, scales));
  }

  return { colors, scales };
}

/**
 * Flatten a Tailwind v3 `theme.colors` object into token names, e.g.
 * `{ primary: { DEFAULT: "#111", foreground: "#fff" }, red: { 500: "#f00" } }`
 * becomes `primary`, `primary-foreground`, `red-500`. Non-string values
 * (nested scales aside, and functions) are skipped.
 */
export function flattenColorScale(
  scale: unknown,
  prefix = "",
  out = new Map<string, string>(),
): Map<string, string> {
  if (typeof scale !== "object" || scale === null) return out;

  for (const [key, value] of Object.entries(scale)) {
    if (key === "DEFAULT") {
      if (typeof value === "string" && prefix) out.set(prefix, value);
      else if (typeof value === "object") flattenColorScale(value, prefix, out);
      continue;
    }

    const name = prefix ? `${prefix}-${key}` : key;
    if (typeof value === "string") {
      out.set(name, value);
    } else if (typeof value === "object" && value !== null) {
      flattenColorScale(value, name, out);
    }
  }

  return out;
}
