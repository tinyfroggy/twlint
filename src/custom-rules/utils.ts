export type ExtractedClassList = {
  offset: number;
  classes: string[];
  raw: string;
  /** Source range of each class token, aligned with `classes`. */
  ranges: [number, number][];
  /** Enclosing JSX/HTML tag name when the list came from a class attribute. */
  component?: string;
};

export type ParsedClass = {
  original: string;
  variant: string;
  variants: string[];
  responsive: string;
  important: boolean;
  leadingImportant: boolean;
  trailingImportant: boolean;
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

function isUrlDoubleSlash(text: string, index: number): boolean {
  if (text[index - 1] === ":") return true;
  const before = text.slice(Math.max(0, index - 12), index);
  return /(?:url\(\s*|\bhttps?:)$/i.test(before);
}

/**
 * Replace comment contents with spaces, preserving offsets and newlines, so
 * the text extractors never lint commented-out markup. Strings are kept
 * intact, so `url("https://...")` and `className="// not a comment"` survive.
 * Single/double quoted prose such as `Don't` ends at a newline (or before an
 * HTML comment) instead of consuming the rest of the file.
 */
export function stripComments(text: string): string {
  let out = "";
  let i = 0;

  while (i < text.length) {
    const char = text[i];

    if (char === "/" && text[i + 1] === "/" && !isUrlDoubleSlash(text, i)) {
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
      out += text.slice(start, i).replace(/[^\r\n]/g, " ");
      continue;
    }

    if (char === "<" && text.startsWith("<!--", i)) {
      const start = i;
      i += 4;
      while (i < text.length && !text.startsWith("-->", i)) i++;
      i = Math.min(i + 3, text.length);
      out += text.slice(start, i).replace(/[^\r\n]/g, " ");
      continue;
    }

    if (char === "`") {
      let j = i + 1;
      let closing = -1;
      while (j < text.length) {
        if (text[j] === "\\") {
          j += 2;
          continue;
        }
        if (text[j] === "`") {
          closing = j;
          break;
        }
        if (text[j] === "<" && text.startsWith("<!--", j)) break;
        j++;
      }
      if (closing === -1) {
        out += char;
        i++;
        continue;
      }
      out += text.slice(i, closing + 1);
      i = closing + 1;
      continue;
    }

    if (char === '"' || char === "'") {
      let j = i + 1;
      let body = "";
      while (j < text.length) {
        const next = text[j];
        if (next === "\\") {
          body += text.slice(j, j + 2);
          j += 2;
          continue;
        }
        if (next === char) {
          body += next;
          j++;
          break;
        }
        if (next === "\n" || next === "\r") break;
        if (next === "<" && text.startsWith("<!--", j)) break;
        body += next;
        j++;
      }
      out += char + body;
      i = j;
      continue;
    }

    out += char;
    i++;
  }

  return out;
}

function splitTokensWithRanges(
  value: string,
  contentStart: number,
): { classes: string[]; ranges: [number, number][]; raw: string } {
  const classes: string[] = [];
  const ranges: [number, number][] = [];
  const tokenRe = /\S+/g;
  let match: RegExpExecArray | null;
  while ((match = tokenRe.exec(value)) !== null) {
    classes.push(match[0]);
    const start = contentStart + match.index;
    ranges.push([start, start + match[0].length]);
  }
  return { classes, ranges, raw: value.trim() };
}

export function extractClassLists(
  text: string,
  source: string = stripComments(text),
): ExtractedClassList[] {
  const results: ExtractedClassList[] = [];
  const elements = parseElements(source);
  for (const element of elements) {
    results.push(...classSitesForElement(element));
  }

  for (const { value, contentStart, offset } of applyMatches(source)) {
    const site = splitTokensWithRanges(value, contentStart);
    if (site.classes.length === 0) continue;
    results.push({ offset, ...site });
  }

  results.sort((a, b) => a.offset - b.offset || (a.ranges[0]?.[0] ?? 0) - (b.ranges[0]?.[0] ?? 0));
  return dedupeSites(results);
}

export function extractApplyBlocks(
  text: string,
  source: string = stripComments(text),
): ExtractedClassList[] {
  const results: ExtractedClassList[] = [];
  for (const { value, contentStart, offset } of applyMatches(source)) {
    const site = splitTokensWithRanges(value, contentStart);
    if (site.classes.length === 0) continue;
    results.push({ offset, ...site });
  }
  return results;
}

function applyMatches(source: string): { value: string; contentStart: number; offset: number }[] {
  const matches: { value: string; contentStart: number; offset: number }[] = [];
  const re = /@apply\s+([^;]+)/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(source)) !== null) {
    const value = match[1] ?? "";
    const valueAt = match.index + match[0].indexOf(value);
    matches.push({ value, contentStart: valueAt, offset: match.index });
  }
  return matches;
}

export type ClassAttributeValue = { offset: number; value: string };

/**
 * Class attribute values with their source offsets, before trimming. Used by
 * whitespace rules that need the exact original text.
 */
export function extractClassAttributeValues(
  text: string,
  source: string = stripComments(text),
): ClassAttributeValue[] {
  const results: ClassAttributeValue[] = [];
  for (const element of parseElements(source)) {
    for (const entry of element.entries) {
      if (entry.name !== "class" && entry.name !== "className" && entry.name !== "class:list") {
        continue;
      }
      if (!entry.expression) {
        if (entry.value.trim() === "") continue;
        results.push({ offset: entry.valueOffset, value: entry.value });
        continue;
      }
      const literal = simpleLiteralInExpression(entry.value, entry.valueOffset);
      if (literal && literal.value.trim() !== "") {
        results.push({ offset: literal.valueOffset, value: literal.value });
      }
    }
  }
  for (const { value, contentStart } of applyMatches(source)) {
    if (value.trim() === "") continue;
    results.push({ offset: contentStart, value });
  }
  results.sort((a, b) => a.offset - b.offset);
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
  source: string = stripComments(text),
): ExtractedClassList[] {
  const results: ExtractedClassList[] = [];
  const callRe = /(?<![\w$.])([A-Za-z_$][\w$]*)\s*\(/g;
  let match: RegExpExecArray | null;

  while ((match = callRe.exec(source)) !== null) {
    if (!functions.has(match[1])) continue;

    const openParen = match.index + match[0].length - 1;
    const closeParen = findMatchingParen(source, openParen);
    if (closeParen === -1) continue;

    const sites = extractArgumentSites(source, openParen + 1, closeParen, match.index);
    results.push(...sites);

    // Resume just after the opening paren so nested helper calls are visited.
    callRe.lastIndex = openParen + 1;
  }

  return dedupeSites(results);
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

function extractArgumentSites(
  text: string,
  start: number,
  end: number,
  callOffset: number,
): ExtractedClassList[] {
  const results: ExtractedClassList[] = [];
  const stack: string[] = [];
  let i = start;

  const pushSite = (value: string, contentStart: number) => {
    const site = splitTokensWithRanges(value, contentStart);
    if (site.classes.length === 0) return;
    results.push({ offset: callOffset, ...site });
  };

  while (i < end) {
    const char = text[i];

    if (char === '"' || char === "'") {
      const literal = readQuoted(text, i, end);
      if (!stack.includes("(") && !isComparisonOperand(text, i)) {
        pushSite(text.slice(i + 1, Math.max(i + 1, literal.next - 1)), i + 1);
      }
      i = literal.next;
      continue;
    }

    if (char === "`") {
      const template = readTemplateSites(text, i, end);
      if (!stack.includes("(") && !isComparisonOperand(text, i)) {
        for (const part of template.parts) pushSite(part.value, part.start);
      }
      i = template.next;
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

  return results;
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

export type TemplatePart = { value: string; start: number };

function readTemplateSites(
  text: string,
  start: number,
  end = text.length,
): { parts: TemplatePart[]; next: number } {
  const parts: TemplatePart[] = [];
  let partStart = start + 1;
  let i = start + 1;

  while (i < end) {
    const char = text[i];
    if (char === "\\") {
      i += 2;
      continue;
    }
    if (char === "`") {
      if (i > partStart) parts.push({ value: text.slice(partStart, i), start: partStart });
      return { parts, next: i + 1 };
    }

    if (char === "$" && text[i + 1] === "{") {
      if (i > partStart) parts.push({ value: text.slice(partStart, i), start: partStart });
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
      partStart = i;
      continue;
    }

    i++;
  }

  if (end > partStart) parts.push({ value: text.slice(partStart, end), start: partStart });
  return { parts, next: i };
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
  let leadingImportant = false;
  if (remaining.startsWith("!")) {
    leadingImportant = true;
    remaining = remaining.slice(1);
  }

  const parts = splitVariantParts(remaining);
  const variants = parts.length > 1 ? parts.slice(0, -1) : [];
  const variant = variants.join(":");
  remaining = parts[parts.length - 1];

  // `hover:!p-4` puts the marker after the variant, not at the start.
  if (remaining.startsWith("!")) {
    leadingImportant = true;
    remaining = remaining.slice(1);
  }

  let trailingImportant = false;
  if (remaining.length > 1 && remaining.endsWith("!")) {
    trailingImportant = true;
    remaining = remaining.slice(0, -1);
  }

  const negative = remaining.startsWith("-");
  if (negative) remaining = remaining.slice(1);

  return {
    original: name,
    variant,
    variants,
    responsive: responsiveVariant(variants),
    important: leadingImportant || trailingImportant,
    leadingImportant,
    trailingImportant,
    negative,
    base: remaining,
  };
}

export function stripVariants(name: string): string {
  return parseClassName(name).base;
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

export type ExtractedAttribute = {
  name: string;
  nameOffset: number;
  value: string;
  valueOffset: number;
  valueEnd: number;
  quote?: string;
  expression?: boolean;
  literal?: { value: string; offset: number; end: number };
};

export type ExtractedElement = {
  tag: string;
  offset: number;
  attrs: Record<string, string>;
  entries: ExtractedAttribute[];
  selfClosing: boolean;
};

export function extractElements(
  text: string,
  source: string = stripComments(text),
): ExtractedElement[] {
  return parseElements(source);
}

function parseElements(source: string): ExtractedElement[] {
  const results: ExtractedElement[] = [];
  let i = 0;

  while (i < source.length) {
    const lt = source.indexOf("<", i);
    if (lt === -1) break;
    if (source[lt + 1] === "/" || !/[A-Za-z]/.test(source[lt + 1] ?? "")) {
      i = lt + 1;
      continue;
    }

    const nameMatch = /^[A-Za-z][\w.:-]*/.exec(source.slice(lt + 1));
    if (!nameMatch) {
      i = lt + 1;
      continue;
    }
    const tag = nameMatch[0];
    const attrStart = lt + 1 + tag.length;
    const end = findTagEnd(source, attrStart);
    if (end === -1) {
      i = lt + 1;
      continue;
    }

    const attrRegion = source.slice(attrStart, end);
    const trimmedRegion = attrRegion.trimEnd();
    const selfClosing = trimmedRegion.endsWith("/");
    const entries = parseAttributes(attrRegion, attrStart);
    const attrs: Record<string, string> = {};
    for (const entry of entries) attrs[entry.name] = entry.value;

    results.push({ tag, offset: lt, attrs, entries, selfClosing });
    i = end + 1;
  }

  return results;
}

function findTagEnd(source: string, start: number): number {
  let quote: string | null = null;
  let braceDepth = 0;

  for (let i = start; i < source.length; i++) {
    const char = source[i];
    if (quote !== null) {
      if (char === "\\") {
        i++;
        continue;
      }
      if (char === quote) quote = null;
      continue;
    }
    if (char === '"' || char === "'" || char === "`") {
      quote = char;
      continue;
    }
    if (char === "{") {
      braceDepth++;
      continue;
    }
    if (char === "}") {
      if (braceDepth > 0) braceDepth--;
      continue;
    }
    if (char === ">" && braceDepth === 0) return i;
  }

  return -1;
}

function parseAttributes(region: string, baseOffset: number): ExtractedAttribute[] {
  const entries: ExtractedAttribute[] = [];
  let i = 0;

  while (i < region.length) {
    while (i < region.length && /\s/.test(region[i])) i++;
    if (i >= region.length) break;
    if (region[i] === "/") {
      i++;
      continue;
    }

    const nameStart = i;
    while (i < region.length && !/[\s=/>]/.test(region[i])) i++;
    const name = region.slice(nameStart, i);
    if (!name) {
      i++;
      continue;
    }
    const nameOffset = baseOffset + nameStart;

    while (i < region.length && /\s/.test(region[i])) i++;
    if (region[i] !== "=") {
      entries.push({
        name,
        nameOffset,
        value: "",
        valueOffset: nameOffset + name.length,
        valueEnd: nameOffset + name.length,
      });
      continue;
    }
    i++;
    while (i < region.length && /\s/.test(region[i])) i++;

    const char = region[i];
    if (char === '"' || char === "'") {
      const quote = char;
      i++;
      const contentStart = i;
      while (i < region.length) {
        if (region[i] === "\\" && i + 1 < region.length) {
          i += 2;
          continue;
        }
        if (region[i] === quote) break;
        i++;
      }
      const contentEnd = i;
      if (i < region.length && region[i] === quote) i++;
      const value = region.slice(contentStart, contentEnd);
      entries.push({
        name,
        nameOffset,
        value,
        valueOffset: baseOffset + contentStart,
        valueEnd: baseOffset + contentEnd,
        quote,
        literal: { value, offset: baseOffset + contentStart, end: baseOffset + contentEnd },
      });
      continue;
    }

    if (char === "{") {
      const exprStart = i;
      let depth = 0;
      let quote: string | null = null;
      while (i < region.length) {
        const c = region[i];
        if (quote !== null) {
          if (c === "\\") {
            i += 2;
            continue;
          }
          if (c === quote) quote = null;
          i++;
          continue;
        }
        if (c === '"' || c === "'" || c === "`") {
          quote = c;
          i++;
          continue;
        }
        if (c === "{") depth++;
        if (c === "}") {
          depth--;
          if (depth === 0) {
            i++;
            break;
          }
        }
        i++;
      }
      const exprEnd = i;
      const value = region.slice(exprStart, exprEnd);
      const literal = literalInExpression(value, baseOffset + exprStart);
      entries.push({
        name,
        nameOffset,
        value,
        valueOffset: baseOffset + exprStart,
        valueEnd: baseOffset + exprEnd,
        expression: true,
        ...(literal ? { literal } : {}),
      });
      continue;
    }

    const valueStart = i;
    while (i < region.length && !/[\s>]/.test(region[i])) i++;
    const value = region.slice(valueStart, i);
    entries.push({
      name,
      nameOffset,
      value,
      valueOffset: baseOffset + valueStart,
      valueEnd: baseOffset + i,
      literal: { value, offset: baseOffset + valueStart, end: baseOffset + i },
    });
  }

  return entries;
}

function trimExpression(inner: string, innerOffset: number): { text: string; offset: number } {
  const leading = inner.length - inner.trimStart().length;
  const trimmed = inner.trim();
  return { text: trimmed, offset: innerOffset + leading };
}

function unquoteLiteral(
  raw: string,
  offset: number,
): { value: string; valueOffset: number } | null {
  const char = raw[0];
  if (char === '"' || char === "'") {
    if (raw.length < 2 || raw[raw.length - 1] !== char) return null;
    return { value: raw.slice(1, -1), valueOffset: offset + 1 };
  }
  if (char === "`") {
    if (raw.length < 2 || raw[raw.length - 1] !== "`") return null;
    const content = raw.slice(1, -1);
    if (content.includes("${")) return null;
    return { value: content, valueOffset: offset + 1 };
  }
  return null;
}

function literalInExpression(
  expression: string,
  expressionOffset: number,
): { value: string; offset: number; end: number } | undefined {
  if (!expression.startsWith("{") || !expression.endsWith("}")) return undefined;
  const { text, offset } = trimExpression(expression.slice(1, -1), expressionOffset + 1);
  const unquoted = unquoteLiteral(text, offset);
  if (!unquoted) return undefined;
  return {
    value: unquoted.value,
    offset: unquoted.valueOffset,
    end: unquoted.valueOffset + unquoted.value.length,
  };
}

function simpleLiteralInExpression(
  expression: string,
  expressionOffset: number,
): { value: string; valueOffset: number } | null {
  if (!expression.startsWith("{") || !expression.endsWith("}")) return null;
  const { text, offset } = trimExpression(expression.slice(1, -1), expressionOffset + 1);
  return unquoteLiteral(text, offset);
}

function classSitesForElement(element: ExtractedElement): ExtractedClassList[] {
  const results: ExtractedClassList[] = [];
  for (const entry of element.entries) {
    if (entry.name === "class" || entry.name === "className" || entry.name === "class:list") {
      results.push(...classSitesForClassAttribute(entry, element.tag));
      continue;
    }
    if (entry.name === ":class" || entry.name === "v-bind:class") {
      const expression = entry.expression ? entry.value.slice(1, -1) : entry.value;
      const expressionOffset = entry.expression ? entry.valueOffset + 1 : entry.valueOffset;
      results.push(...scanExpressionClassSites(expression, expressionOffset, element.tag));
    }
  }
  return results;
}

function classSitesForClassAttribute(
  entry: ExtractedAttribute,
  component: string,
): ExtractedClassList[] {
  if (!entry.expression) {
    const site = splitTokensWithRanges(entry.value, entry.valueOffset);
    if (site.classes.length === 0) return [];
    return [{ offset: entry.nameOffset, ...site, component }];
  }

  const simple = simpleLiteralInExpression(entry.value, entry.valueOffset);
  if (simple && simple.value.trim() !== "") {
    const site = splitTokensWithRanges(simple.value, simple.valueOffset);
    if (site.classes.length === 0) return [];
    return [{ offset: entry.nameOffset, ...site, component }];
  }

  const expression = entry.value.slice(1, -1);
  const expressionOffset = entry.valueOffset + 1;
  return scanExpressionClassSites(expression, expressionOffset, component).map((site) => ({
    ...site,
    offset: entry.nameOffset,
  }));
}

function scanExpressionClassSites(
  expression: string,
  baseOffset: number,
  component?: string,
): ExtractedClassList[] {
  const results: ExtractedClassList[] = [];
  let i = 0;

  const push = (value: string, start: number, offset: number) => {
    const site = splitTokensWithRanges(value, start);
    if (site.classes.length === 0) return;
    results.push({ offset, ...site, ...(component ? { component } : {}) });
  };

  while (i < expression.length) {
    const char = expression[i];
    if (char === '"' || char === "'") {
      const literal = readQuoted(expression, i);
      const content = expression.slice(i + 1, Math.max(i + 1, literal.next - 1));
      push(content, baseOffset + i + 1, baseOffset + i + 1);
      i = literal.next;
      continue;
    }
    if (char === "`") {
      const template = readTemplateSites(expression, i);
      for (const part of template.parts) {
        push(part.value, baseOffset + part.start, baseOffset + part.start);
      }
      i = template.next;
      continue;
    }
    if (char === "/" && expression[i + 1] === "/") {
      i = skipLineComment(expression, i);
      continue;
    }
    if (char === "/" && expression[i + 1] === "*") {
      i = skipBlockComment(expression, i);
      continue;
    }
    i++;
  }

  return results;
}

export type ElementClassList = {
  tag: string;
  offset: number;
  classes: string[];
  raw: string;
  ranges: [number, number][];
  isComponent: boolean;
  component?: string;
};

export function extractElementsWithClasses(
  text: string,
  source: string = stripComments(text),
): ElementClassList[] {
  const results: ElementClassList[] = [];
  for (const element of parseElements(source)) {
    const sites = classSitesForElement(element);
    if (sites.length === 0) continue;
    const classes: string[] = [];
    const ranges: [number, number][] = [];
    for (const site of sites) {
      for (let i = 0; i < site.classes.length; i++) {
        classes.push(site.classes[i]);
        const range = site.ranges[i];
        if (range) ranges.push(range);
      }
    }
    if (classes.length === 0) continue;
    results.push({
      tag: element.tag,
      offset: element.offset,
      classes,
      raw: classes.join(" "),
      ranges,
      isComponent: isComponentTag(element.tag),
      component: element.tag,
    });
  }
  return results;
}

export function isComponentTag(tag: string): boolean {
  return /^[A-Z]/.test(tag) || tag.includes(".");
}

/**
 * Every string and template literal in the file, as candidate class lists.
 * Used by `scanAllStrings`, which checks strings that are not recognized
 * class sites; comments are skipped and template expressions drop out.
 */
export function extractStringLiterals(
  text: string,
  source: string = stripComments(text),
): ExtractedClassList[] {
  const results: ExtractedClassList[] = [];
  let i = 0;

  const push = (value: string, start: number, offset: number) => {
    const site = splitTokensWithRanges(value, start);
    if (site.classes.length === 0) return;
    results.push({ offset, ...site });
  };

  while (i < source.length) {
    const char = source[i];
    if (char === '"' || char === "'") {
      const literal = readQuoted(source, i);
      const content = source.slice(i + 1, Math.max(i + 1, literal.next - 1));
      push(content, i + 1, i);
      i = literal.next;
      continue;
    }
    if (char === "`") {
      const template = readTemplateSites(source, i);
      for (const part of template.parts) {
        push(part.value, part.start, part.start);
      }
      i = template.next;
      continue;
    }
    i++;
  }

  return results;
}

function dedupeSites(sites: ExtractedClassList[]): ExtractedClassList[] {
  const seen = new Set<string>();
  const out: ExtractedClassList[] = [];
  for (const site of sites) {
    const key = `${site.offset}|${site.ranges.map((r) => r.join(",")).join(";")}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(site);
  }
  return out;
}
