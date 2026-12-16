export type ExtractedClassList = {
  offset: number;
  classes: string[];
  raw: string;
};

export type ParsedClass = {
  original: string;
  variant: string;
  variants: string[];
  responsive: string;
  important: boolean;
  negative: boolean;
  base: string;
};

const RESPONSIVE_VARIANT_SET = new Set([
  "sm",
  "md",
  "lg",
  "xl",
  "2xl",
  "3xl",
  "4xl",
  "5xl",
  "6xl",
  "7xl",
  "max-sm",
  "max-md",
  "max-lg",
  "max-xl",
  "max-2xl",
  "max-3xl",
  "max-4xl",
  "max-5xl",
  "max-6xl",
  "max-7xl",
]);

function splitVariantParts(name: string): string[] {
  const parts: string[] = [];
  let current = "";
  let bracketDepth = 0;

  for (const ch of name) {
    if (ch === "[") bracketDepth++;
    if (ch === "]" && bracketDepth > 0) bracketDepth--;

    if (ch === ":" && bracketDepth === 0) {
      parts.push(current);
      current = "";
      continue;
    }

    current += ch;
  }

  parts.push(current);
  return parts;
}

function responsiveVariant(variants: string[]): string {
  return (
    variants.find(
      (v) => RESPONSIVE_VARIANT_SET.has(v) || v.startsWith("min-[") || v.startsWith("max-["),
    ) ?? ""
  );
}

const CLASS_PATTERNS = [
  /(?:className|class)\s*=\s*"([^"]*)"/g,
  /(?:className|class)\s*=\s*'([^']*)'/g,
  /(?:className|class)\s*=\s*\{'([^']*)'\}/g,
  /(?:className|class)\s*=\s*\{"([^"]*)"\}/g,
  /class:list\s*=\s*"([^"]*)"/g,
  /class:list\s*=\s*'([^']*)'/g,
  /@apply\s+([^;]+)/g,
];

/**
 * Replace comment contents with spaces, preserving offsets and newlines, so
 * the text extractors never lint commented-out markup. Strings are kept
 * intact, so `url("https://...")` and `className="// not a comment"` survive.
 */
export function stripComments(text: string): string {
  let out = "";
  let i = 0;

  while (i < text.length) {
    const char = text[i];

    if (char === "/" && text[i + 1] === "/") {
      const start = i;
      i += 2;
      while (i < text.length && text[i] !== "\n") i++;
      out += " ".repeat(i - start);
      continue;
    }

    if (char === "/" && text[i + 1] === "*") {
      const start = i;
      i += 2;
      while (i < text.length && !(text[i] === "*" && text[i + 1] === "/")) i++;
      i = Math.min(i + 2, text.length);
      out += text.slice(start, i).replace(/[^\n]/g, " ");
      continue;
    }

    if (char === "<" && text.startsWith("<!--", i)) {
      const start = i;
      i += 4;
      while (i < text.length && !text.startsWith("-->", i)) i++;
      i = Math.min(i + 3, text.length);
      out += text.slice(start, i).replace(/[^\n]/g, " ");
      continue;
    }

    if (char === '"' || char === "'" || char === "`") {
      out += char;
      i++;
      while (i < text.length) {
        if (text[i] === "\\") {
          out += text.slice(i, i + 2);
          i += 2;
          continue;
        }
        out += text[i];
        i++;
        if (text[i - 1] === char) break;
      }
      continue;
    }

    out += char;
    i++;
  }

  return out;
}

export function extractClassLists(text: string): ExtractedClassList[] {
  const results: ExtractedClassList[] = [];
  const source = stripComments(text);

  for (const pattern of CLASS_PATTERNS) {
    pattern.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = pattern.exec(source)) !== null) {
      const classStr = match[1];
      if (!classStr) continue;
      const trimmed = classStr.trim();
      if (!trimmed) continue;
      const classes = trimmed.split(/\s+/).filter(Boolean);
      results.push({ offset: match.index, classes, raw: trimmed });
    }
  }

  return results;
}

export type ClassAttributeValue = { offset: number; value: string };

/**
 * Class attribute values with their source offsets, before trimming. Used by
 * whitespace rules that need the exact original text.
 */
export function extractClassAttributeValues(text: string): ClassAttributeValue[] {
  const results: ClassAttributeValue[] = [];
  const source = stripComments(text);

  for (const pattern of CLASS_PATTERNS) {
    pattern.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = pattern.exec(source)) !== null) {
      const value = match[1];
      if (value === undefined || value.trim() === "") continue;
      const relative = match[0].lastIndexOf(value);
      results.push({ offset: match.index + Math.max(relative, 0), value });
    }
  }

  return results;
}

/**
 * Class-helper functions whose string arguments are class lists. `cva` and
 * `tv` are intentionally absent: their objects mix variant names and values,
 * so a text scan cannot tell a class from a variant name.
 */
export const CLASS_HELPER_FUNCTIONS = new Set([
  "cn",
  "clsx",
  "cx",
  "classnames",
  "classNames",
  "twMerge",
  "twJoin",
  "tw",
]);

/**
 * Variant helpers whose string values are classes. `cva`/`tv` objects also
 * carry quoted variant values such as `"sm"`, so only rules that judge a
 * class by shape (not existence) should scan them.
 */
export const VARIANT_CLASS_FUNCTIONS = new Set([...CLASS_HELPER_FUNCTIONS, "cva", "tv"]);

/**
 * Extract class lists from `cn("...")`-style helper calls. Collects string and
 * template-literal static segments at the helper's own argument level, and
 * skips literals nested inside other calls so `cn(format("yyyy-MM-dd"), "p-4")`
 * only yields class-looking strings.
 */
export function extractHelperClassLists(
  text: string,
  functions: Set<string> = CLASS_HELPER_FUNCTIONS,
): ExtractedClassList[] {
  const results: ExtractedClassList[] = [];
  const source = stripComments(text);
  const callRe = /(?<![\w$.])([A-Za-z_$][\w$]*)\s*\(/g;
  let match: RegExpExecArray | null;

  while ((match = callRe.exec(source)) !== null) {
    if (!functions.has(match[1])) continue;

    const openParen = match.index + match[0].length - 1;
    const closeParen = findMatchingParen(source, openParen);
    if (closeParen === -1) continue;

    const classes = extractArgumentClasses(source, openParen + 1, closeParen);
    if (classes.length > 0) {
      results.push({ offset: match.index, classes, raw: classes.join(" ") });
    }

    // Resume just after the opening paren so nested helper calls are visited.
    callRe.lastIndex = openParen + 1;
  }

  return results;
}

function findMatchingParen(text: string, openParen: number): number {
  let depth = 0;

  for (let i = openParen; i < text.length; i++) {
    const char = text[i];

    if (char === '"' || char === "'") {
      i = readQuoted(text, i).next - 1;
      continue;
    }

    if (char === "`") {
      i = readTemplate(text, i).next - 1;
      continue;
    }

    if (char === "/" && text[i + 1] === "/") {
      i = skipLineComment(text, i) - 1;
      continue;
    }

    if (char === "/" && text[i + 1] === "*") {
      i = skipBlockComment(text, i) - 1;
      continue;
    }

    if (char === "(") {
      depth++;
    } else if (char === ")") {
      depth--;
      if (depth === 0) return i;
    }
  }

  return -1;
}

function extractArgumentClasses(text: string, start: number, end: number): string[] {
  const classes: string[] = [];
  const stack: string[] = [];
  let i = start;

  while (i < end) {
    const char = text[i];

    if (char === '"' || char === "'") {
      const literal = readQuoted(text, i, end);
      if (!stack.includes("(") && !isComparisonOperand(text, i)) pushTokens(classes, literal.value);
      i = literal.next;
      continue;
    }

    if (char === "`") {
      const literal = readTemplate(text, i, end);
      if (!stack.includes("(") && !isComparisonOperand(text, i)) pushTokens(classes, literal.value);
      i = literal.next;
      continue;
    }

    if (char === "/" && text[i + 1] === "/") {
      i = skipLineComment(text, i, end);
      continue;
    }

    if (char === "/" && text[i + 1] === "*") {
      i = skipBlockComment(text, i, end);
      continue;
    }

    if (char === "(" || char === "[" || char === "{") {
      stack.push(char);
      i++;
      continue;
    }

    if (char === ")" || char === "]" || char === "}") {
      stack.pop();
      i++;
      continue;
    }

    i++;
  }

  return classes;
}

/**
 * True when a literal is the right-hand side of a comparison, as in
 * `tone === "destructive"`, where the string is a value, not a class.
 */
function isComparisonOperand(text: string, start: number): boolean {
  let i = start - 1;
  while (i >= 0 && /\s/.test(text[i])) i--;

  let operator = "";
  while (i >= 0 && /[=!<>]/.test(text[i])) {
    operator = text[i] + operator;
    i--;
  }

  return operator === "==" || operator === "===" || operator === "!=" || operator === "!==";
}

function pushTokens(target: string[], value: string): void {
  for (const token of value.split(/\s+/)) {
    if (token) target.push(token);
  }
}

function readQuoted(
  text: string,
  start: number,
  end = text.length,
): { value: string; next: number } {
  const quote = text[start];
  let value = "";
  let i = start + 1;

  while (i < end) {
    const char = text[i];
    if (char === "\\") {
      value += text[i + 1] ?? "";
      i += 2;
      continue;
    }
    if (char === quote) return { value, next: i + 1 };
    value += char;
    i++;
  }

  return { value, next: i };
}

function readTemplate(
  text: string,
  start: number,
  end = text.length,
): { value: string; next: number } {
  let value = "";
  let i = start + 1;

  while (i < end) {
    const char = text[i];
    if (char === "\\") {
      value += text[i + 1] ?? "";
      i += 2;
      continue;
    }
    if (char === "`") return { value, next: i + 1 };

    if (char === "$" && text[i + 1] === "{") {
      value += " ";
      let depth = 1;
      i += 2;
      while (i < end && depth > 0) {
        const inner = text[i];
        if (inner === '"' || inner === "'") {
          i = readQuoted(text, i, end).next;
          continue;
        }
        if (inner === "`") {
          i = readTemplate(text, i, end).next;
          continue;
        }
        if (inner === "{") depth++;
        if (inner === "}") depth--;
        i++;
      }
      continue;
    }

    value += char;
    i++;
  }

  return { value, next: i };
}

function skipLineComment(text: string, start: number, end = text.length): number {
  let i = start;
  while (i < end && text[i] !== "\n") i++;
  return i;
}

function skipBlockComment(text: string, start: number, end = text.length): number {
  let i = start + 2;
  while (i < end && !(text[i] === "*" && text[i + 1] === "/")) i++;
  return Math.min(i + 2, end);
}

export function parseClassName(name: string): ParsedClass {
  let remaining = name;
  let important = remaining.startsWith("!");
  if (important) remaining = remaining.slice(1);

  const parts = splitVariantParts(remaining);
  const variants = parts.length > 1 ? parts.slice(0, -1) : [];
  const variant = variants.join(":");
  remaining = parts[parts.length - 1];

  // `hover:!p-4` puts the marker after the variant, not at the start.
  if (remaining.startsWith("!")) {
    important = true;
    remaining = remaining.slice(1);
  }

  const negative = remaining.startsWith("-");
  if (negative) remaining = remaining.slice(1);

  return {
    original: name,
    variant,
    variants,
    responsive: responsiveVariant(variants),
    important,
    negative,
    base: remaining,
  };
}

export function stripVariants(name: string): string {
  return parseClassName(name).base;
}

export type ExtractedElement = {
  tag: string;
  offset: number;
  attrs: Record<string, string>;
  selfClosing: boolean;
};

export function extractElements(text: string): ExtractedElement[] {
  const results: ExtractedElement[] = [];
  const source = stripComments(text);
  const re = /<([A-Za-z][\w]*(?:\.[A-Za-z][\w]*)*)((?:\s+[^>]*?)?)(\s*\/?\s*)>/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(source)) !== null) {
    const tag = match[1];
    const attrStr = match[2];
    const closing = match[3];
    const selfClosing = closing.includes("/");

    const attrs: Record<string, string> = {};
    const attrRe = /(\w+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|(\S+)))?/g;
    let attrMatch: RegExpExecArray | null;
    while ((attrMatch = attrRe.exec(attrStr)) !== null) {
      const value = attrMatch[2] ?? attrMatch[3] ?? attrMatch[4] ?? "";
      attrs[attrMatch[1]] = value;
    }

    results.push({ tag, offset: match.index, attrs, selfClosing });
  }
  return results;
}

export const INLINE_TAGS = new Set([
  "a",
  "abbr",
  "acronym",
  "b",
  "bdo",
  "big",
  "br",
  "button",
  "cite",
  "code",
  "dfn",
  "em",
  "i",
  "img",
  "input",
  "kbd",
  "label",
  "map",
  "object",
  "q",
  "samp",
  "script",
  "select",
  "small",
  "span",
  "strong",
  "sub",
  "sup",
  "textarea",
  "time",
  "tt",
  "u",
  "var",
]);

export type ElementClassList = {
  tag: string;
  offset: number;
  classes: string[];
  raw: string;
  isComponent: boolean;
};

const ELEMENT_CLASS_PATTERNS = [
  /<([A-Za-z][\w]*(?:\.[A-Za-z][\w]*)*)[^>]*?(?:className|class)\s*=\s*"([^"]*)"/g,
  /<([A-Za-z][\w]*(?:\.[A-Za-z][\w]*)*)[^>]*?(?:className|class)\s*=\s*'([^']*)'/g,
  /<([A-Za-z][\w]*(?:\.[A-Za-z][\w]*)*)[^>]*?(?:className|class)\s*=\s*\{'([^']*)'\}/g,
  /<([A-Za-z][\w]*(?:\.[A-Za-z][\w]*)*)[^>]*?(?:className|class)\s*=\s*\{"([^"]*)"\}/g,
];

export function extractElementsWithClasses(text: string): ElementClassList[] {
  const results: ElementClassList[] = [];
  const source = stripComments(text);
  const seen = new Set<number>();
  for (const pattern of ELEMENT_CLASS_PATTERNS) {
    pattern.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = pattern.exec(source)) !== null) {
      if (seen.has(match.index)) continue;
      seen.add(match.index);
      const tag = match[1];
      const classStr = match[2] ?? match[3] ?? match[4] ?? "";
      if (!classStr) continue;
      const trimmed = classStr.trim();
      if (!trimmed) continue;
      const classes = trimmed.split(/\s+/).filter(Boolean);
      results.push({
        tag,
        offset: match.index,
        classes,
        raw: trimmed,
        isComponent: /^[A-Z]/.test(tag) || tag.includes("."),
      });
    }
  }
  return results;
}

export function extractApplyBlocks(text: string): ExtractedClassList[] {
  const results: ExtractedClassList[] = [];
  const source = stripComments(text);
  const re = /@apply\s+([^;]+)/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(source)) !== null) {
    const classStr = match[1];
    if (!classStr) continue;
    const trimmed = classStr.trim();
    if (!trimmed) continue;
    const classes = trimmed.split(/\s+/).filter(Boolean);
    results.push({ offset: match.index, classes, raw: trimmed });
  }
  return results;
}

/**
 * Every string and template literal in the file, as candidate class lists.
 * Used by `scanAllStrings`, which checks strings that are not recognized
 * class sites; comments are skipped and template expressions drop out.
 */
export function extractStringLiterals(text: string): ExtractedClassList[] {
  const results: ExtractedClassList[] = [];
  let i = 0;

  while (i < text.length) {
    const char = text[i];

    if (char === "/" && text[i + 1] === "/") {
      i = skipLineComment(text, i);
      continue;
    }
    if (char === "/" && text[i + 1] === "*") {
      i = skipBlockComment(text, i);
      continue;
    }
    if (char === '"' || char === "'") {
      const literal = readQuoted(text, i);
      pushCandidate(results, i, literal.value);
      i = literal.next;
      continue;
    }
    if (char === "`") {
      const literal = readTemplate(text, i);
      pushCandidate(results, i, literal.value);
      i = literal.next;
      continue;
    }

    i++;
  }

  return results;
}

function pushCandidate(results: ExtractedClassList[], offset: number, value: string): void {
  const trimmed = value.trim();
  if (!trimmed) return;
  const classes = trimmed.split(/\s+/).filter(Boolean);
  if (classes.length === 0) return;
  results.push({ offset, classes, raw: trimmed });
}
