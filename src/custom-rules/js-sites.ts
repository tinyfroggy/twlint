import { parse } from "@babel/parser";

import { VARIANT_CLASS_FUNCTIONS } from "./utils.js";

import type { ExtractedClassList } from "./utils.js";

export type JsClassSite = ExtractedClassList & {
  component?: string;
};

/**
 * Minimal Babel AST node shape. Structural checks replace the
 * `@babel/types` helpers so the package does not need that direct
 * dependency (`@babel/parser` still provides the parser itself).
 */
type Node = {
  type: string;
  start?: number | null;
  end?: number | null;
  [key: string]: unknown;
};

type FileNode = Node & { program?: unknown };

const JS_EXTENSIONS = new Set([".js", ".jsx", ".ts", ".tsx", ".mjs", ".cjs"]);

/** Props whose value is a class list. */
const CLASS_PROP_NAMES = new Set(["className", "class", "classNames", "wrapperClassName"]);

export function isJsFile(filePath: string): boolean {
  const dot = filePath.lastIndexOf(".");
  return dot !== -1 && JS_EXTENSIONS.has(filePath.slice(dot).toLowerCase());
}

type Literal = {
  offset: number;
  value: string;
  contentStart: number;
  contentEnd: number;
};

const PARSE_OPTIONS = [
  { sourceType: "unambiguous" as const, plugins: ["typescript", "jsx"] as const },
  { sourceType: "unambiguous" as const, plugins: ["jsx"] as const },
  { sourceType: "unambiguous" as const, plugins: ["typescript"] as const },
  { sourceType: "unambiguous" as const, plugins: [] as const },
];

const parseCache = new Map<string, FileNode | null>();
const MAX_PARSE_CACHE = 8;
let parseCount = 0;

/** Number of Babel parse attempts performed by this module (for cache tests). */
export function getJsParseCount(): number {
  return parseCount;
}

export function resetJsParseCount(): void {
  parseCount = 0;
}

export function clearJsParseCache(): void {
  parseCache.clear();
}

function parseProgram(text: string): FileNode | null {
  if (parseCache.has(text)) {
    const cached = parseCache.get(text);
    if (cached !== undefined) return cached;
  }

  parseCount++;
  let program: FileNode | null = null;
  for (const options of PARSE_OPTIONS) {
    try {
      program = parse(text, {
        sourceType: options.sourceType,
        plugins: [...options.plugins],
        errorRecovery: true,
      }) as unknown as FileNode;
      break;
    } catch {
      // Try the next plugin combination.
    }
  }

  parseCache.set(text, program);
  if (parseCache.size > MAX_PARSE_CACHE) {
    const oldest = parseCache.keys().next().value;
    if (oldest !== undefined) parseCache.delete(oldest);
  }
  return program;
}

function isNode(value: unknown): value is Node {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as { type?: unknown }).type === "string"
  );
}

function isType(node: Node | null | undefined, type: string): boolean {
  return node?.type === type;
}

function asNode(value: unknown): Node | null {
  return isNode(value) ? value : null;
}

function nodeName(node: Node): string | null {
  return typeof node.name === "string" ? (node.name as string) : null;
}

function nodeValue(node: Node): string | null {
  return typeof node.value === "string" ? (node.value as string) : null;
}

const SKIP_KEYS = new Set(["loc", "start", "end", "leadingComments", "trailingComments", "extra"]);

function walk(node: Node, visit: (node: Node) => void): void {
  visit(node);

  const record = node as unknown as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (SKIP_KEYS.has(key)) continue;
    const value = record[key];
    if (Array.isArray(value)) {
      for (const item of value) {
        if (isNode(item)) walk(item, visit);
      }
    } else if (isNode(value)) {
      walk(value, visit);
    }
  }
}

function staticKeyName(node: Node | null | undefined): string | null {
  if (!node) return null;
  if (isType(node, "Identifier")) return nodeName(node);
  if (isType(node, "StringLiteral")) return nodeValue(node);
  return null;
}

function stringLiteral(node: Node): Literal | null {
  if (!isType(node, "StringLiteral")) return null;
  const value = nodeValue(node);
  const start = node.start ?? -1;
  const end = node.end ?? -1;
  if (value === null || start < 0 || end < start) return null;
  return {
    offset: start,
    value,
    contentStart: start + 1,
    contentEnd: end - 1,
  };
}

function templateQuasis(node: Node): Literal[] {
  if (!isType(node, "TemplateLiteral")) return [];
  const quasis = node.quasis;
  if (!Array.isArray(quasis)) return [];
  return quasis.flatMap((quasi) => {
    if (!isNode(quasi)) return [];
    const value = (quasi.value as { cooked?: unknown } | undefined)?.cooked;
    if (typeof value !== "string") return [];
    const start = quasi.start ?? -1;
    const end = quasi.end ?? -1;
    if (start < 0 || end < start) return [];
    return [
      {
        offset: start,
        value,
        contentStart: start,
        contentEnd: end,
      },
    ];
  });
}

function resolveLiterals(
  node: Node | null | undefined,
  bindings: Map<string, Node>,
  seen: Set<string>,
  functions: Set<string>,
): Literal[] {
  if (!node) return [];

  if (isType(node, "StringLiteral")) {
    const literal = stringLiteral(node);
    return literal ? [literal] : [];
  }

  if (isType(node, "TemplateLiteral")) {
    return templateQuasis(node);
  }

  if (isType(node, "Identifier")) {
    const name = nodeName(node);
    if (!name) return [];
    if (seen.has(name)) return [];
    const init = bindings.get(name);
    if (!init) return [];
    seen.add(name);
    const resolved = resolveLiterals(init, bindings, seen, functions);
    seen.delete(name);
    return resolved;
  }

  if (
    isType(node, "ParenthesizedExpression") ||
    isType(node, "TSAsExpression") ||
    isType(node, "TSSatisfiesExpression") ||
    isType(node, "TSNonNullExpression") ||
    isType(node, "TSTypeAssertion") ||
    isType(node, "TypeCastExpression")
  ) {
    return resolveLiterals(asNode(node.expression), bindings, seen, functions);
  }

  if (isType(node, "LogicalExpression") || isType(node, "BinaryExpression")) {
    const operator = node.operator;
    if (operator === "||" || operator === "??" || operator === "&&") {
      return [
        ...resolveLiterals(asNode(node.left), bindings, seen, functions),
        ...resolveLiterals(asNode(node.right), bindings, seen, functions),
      ];
    }
    return [];
  }

  if (isType(node, "ConditionalExpression")) {
    return [
      ...resolveLiterals(asNode(node.consequent), bindings, seen, functions),
      ...resolveLiterals(asNode(node.alternate), bindings, seen, functions),
    ];
  }

  if (isType(node, "ArrayExpression")) {
    const elements = node.elements;
    if (!Array.isArray(elements)) return [];
    return elements.flatMap((element) =>
      isNode(element) && !isType(element, "SpreadElement")
        ? resolveLiterals(element, bindings, seen, functions)
        : [],
    );
  }

  if (isType(node, "ObjectExpression")) {
    return resolveObjectLiterals(node, bindings, seen, functions);
  }

  if (isType(node, "CallExpression") || isType(node, "OptionalCallExpression")) {
    const callee = asNode(node.callee);
    const calleeName = callee && isType(callee, "Identifier") ? nodeName(callee) : null;
    if (calleeName && functions.has(calleeName)) {
      const args = node.arguments;
      if (!Array.isArray(args)) return [];
      return args.flatMap((argument) =>
        isNode(argument) && !isType(argument, "ArgumentPlaceholder")
          ? resolveLiterals(argument, bindings, seen, functions)
          : [],
      );
    }
    return [];
  }

  if (isType(node, "JSXExpressionContainer")) {
    return resolveLiterals(asNode(node.expression), bindings, seen, functions);
  }

  return [];
}

function resolveObjectLiterals(
  node: Node,
  bindings: Map<string, Node>,
  seen: Set<string>,
  functions: Set<string>,
): Literal[] {
  const out: Literal[] = [];
  const properties = node.properties;
  if (!Array.isArray(properties)) return out;

  for (const property of properties) {
    if (!isNode(property)) continue;
    if (isType(property, "SpreadElement")) {
      out.push(...resolveLiterals(asNode(property.argument), bindings, seen, functions));
      continue;
    }
    if (!isType(property, "ObjectProperty")) continue;

    // A quoted key in a classnames-style object is a class.
    const key = asNode(property.key);
    if (
      key &&
      property.computed !== true &&
      isType(key, "StringLiteral") &&
      typeof key.value === "string"
    ) {
      const literal = stringLiteral(key);
      if (literal) out.push(literal);
    }

    out.push(...resolveLiterals(asNode(property.value), bindings, seen, functions));
  }

  return out;
}

function jsxElementName(name: Node | null | undefined): string | null {
  if (!name) return null;
  if (isType(name, "JSXIdentifier")) {
    return typeof name.name === "string" ? (name.name as string) : null;
  }
  if (isType(name, "JSXMemberExpression")) {
    const object = jsxElementName(asNode(name.object));
    const property = asNode(name.property);
    const propertyName =
      property && isType(property, "JSXIdentifier") && typeof property.name === "string"
        ? (property.name as string)
        : null;
    if (!propertyName) return null;
    return object ? `${object}.${propertyName}` : propertyName;
  }
  return null;
}

function jsxAttributeName(name: Node | null | undefined): string | null {
  if (!name) return null;
  if (isType(name, "JSXIdentifier")) return nodeName(name);
  if (isType(name, "JSXNamespacedName")) {
    const namespace = asNode(name.namespace);
    const local = asNode(name.name);
    const nsName = namespace && isType(namespace, "JSXIdentifier") ? nodeName(namespace) : null;
    const localName = local && isType(local, "JSXIdentifier") ? nodeName(local) : null;
    if (nsName && localName) return `${nsName}:${localName}`;
  }
  return null;
}

function attributeExpression(attr: Node): Node | null {
  if (!isType(attr, "JSXAttribute")) return null;
  const value = asNode(attr.value);
  if (!value) return null;
  if (isType(value, "StringLiteral")) return value;
  if (isType(value, "JSXExpressionContainer")) {
    const expression = asNode(value.expression);
    if (expression && !isType(expression, "JSXEmptyExpression")) return expression;
  }
  return null;
}

function classPropertyValue(object: Node): Node | null {
  const properties = object.properties;
  if (!Array.isArray(properties)) return null;
  for (const property of properties) {
    if (!isNode(property)) continue;
    if (!isType(property, "ObjectProperty") || property.computed === true) continue;
    const name = staticKeyName(asNode(property.key));
    if (name && CLASS_PROP_NAMES.has(name)) return asNode(property.value);
  }
  return null;
}

type SiteExpression = { expression: Node; component?: string };

function collectExpressions(program: Node, functions: Set<string>): SiteExpression[] {
  const expressions: SiteExpression[] = [];

  walk(program, (node) => {
    if (isType(node, "JSXOpeningElement")) {
      const component = jsxElementName(asNode(node.name)) ?? undefined;
      const attributes = node.attributes;
      if (!Array.isArray(attributes)) return;
      for (const attr of attributes) {
        if (!isNode(attr)) continue;
        if (isType(attr, "JSXAttribute")) {
          const name = jsxAttributeName(asNode(attr.name));
          if (!name || !CLASS_PROP_NAMES.has(name)) continue;
          const expression = attributeExpression(attr);
          if (expression) expressions.push({ expression, component });
          continue;
        }

        if (isType(attr, "JSXSpreadAttribute")) {
          const argument = asNode(attr.argument);
          if (argument && isType(argument, "ObjectExpression")) {
            const expression = classPropertyValue(argument);
            if (expression) expressions.push({ expression, component });
          }
        }
      }
      return;
    }

    if (isType(node, "ObjectProperty") && node.computed !== true) {
      const name = staticKeyName(asNode(node.key));
      if (name && CLASS_PROP_NAMES.has(name)) {
        const value = asNode(node.value);
        if (value) expressions.push({ expression: value });
      }
      return;
    }

    if (isType(node, "CallExpression")) {
      const callee = asNode(node.callee);
      const calleeName =
        callee && isType(callee, "Identifier") && typeof callee.name === "string"
          ? (callee.name as string)
          : null;
      if (calleeName && functions.has(calleeName)) {
        const args = node.arguments;
        if (!Array.isArray(args)) return;
        for (const argument of args) {
          if (isNode(argument) && !isType(argument, "ArgumentPlaceholder")) {
            expressions.push({ expression: argument });
          }
        }
      }
    }
  });

  return expressions;
}

function tokensFromLiteral(
  text: string,
  literal: Literal,
): { classes: string[]; ranges: [number, number][] } {
  const raw = text.slice(literal.contentStart, literal.contentEnd);
  const ranges: [number, number][] = [];
  const tokenRe = /\S+/g;
  let match: RegExpExecArray | null;
  while ((match = tokenRe.exec(raw)) !== null) {
    const start = literal.contentStart + match.index;
    ranges.push([start, start + match[0].length]);
  }

  let classes = literal.value.split(/\s+/).filter(Boolean);
  if (classes.length !== ranges.length) {
    classes = ranges.map(([start, end]) => text.slice(start, end));
  }
  return { classes, ranges };
}

/**
 * Class sites with literal values resolved through local variable bindings,
 * simple unions/ternaries, objects, arrays, and class-helper calls. Reports
 * each source literal once, so a value read from two sites is not duplicated.
 * Duplicate tokens are preserved as separate occurrences. Returns `[]` when
 * the file cannot be parsed, letting callers fall back to text extraction.
 */
export function collectJsClassSites(
  text: string,
  functions: Set<string> = VARIANT_CLASS_FUNCTIONS,
): JsClassSite[] {
  return collectJsClassSitesOrNull(text, functions) ?? [];
}

/**
 * Like `collectJsClassSites`, but returns `null` when the file cannot be
 * parsed. Callers can then tell "valid JS with no class sites" from "not JS,
 * fall back to text extraction". Files that only hold HTML in template
 * literals parse cleanly and yield no sites, so their plain CSS classes are
 * not mistaken for Tailwind classes.
 */
export function collectJsClassSitesOrNull(
  text: string,
  functions: Set<string> = VARIANT_CLASS_FUNCTIONS,
): JsClassSite[] | null {
  const program = parseProgram(text);
  if (!program) return null;

  const bindings = new Map<string, Node>();
  walk(program, (node) => {
    if (isType(node, "VariableDeclarator")) {
      const id = asNode(node.id);
      const init = asNode(node.init);
      if (id && isType(id, "Identifier") && typeof id.name === "string" && init) {
        bindings.set(id.name as string, init);
      }
    }
  });

  const byOffset = new Map<
    number,
    {
      classes: string[];
      ranges: [number, number][];
      component?: string;
      seenLiterals: Set<string>;
    }
  >();

  for (const { expression, component } of collectExpressions(program, functions)) {
    for (const literal of resolveLiterals(expression, bindings, new Set(), functions)) {
      if (literal.offset < 0) continue;
      const literalKey = `${literal.contentStart}:${literal.contentEnd}`;
      let entry = byOffset.get(literal.offset);
      if (!entry) {
        entry = { classes: [], ranges: [], seenLiterals: new Set() };
        byOffset.set(literal.offset, entry);
      }
      if (entry.seenLiterals.has(literalKey)) continue;
      entry.seenLiterals.add(literalKey);
      if (component && !entry.component) entry.component = component;

      const { classes, ranges } = tokensFromLiteral(text, literal);
      if (classes.length === 0) continue;
      entry.classes.push(...classes);
      entry.ranges.push(...ranges);
    }
  }

  return [...byOffset.entries()]
    .sort(([a], [b]) => a - b)
    .filter(([, entry]) => entry.classes.length > 0)
    .map(([offset, entry]) => ({
      offset,
      classes: entry.classes,
      raw: entry.classes.join(" "),
      ranges: entry.ranges,
      ...(entry.component ? { component: entry.component } : {}),
    }));
}

export type JsTemplatePart = {
  offset: number;
  classes: string[];
  ranges: [number, number][];
};

export type JsTemplateSite = {
  offset: number;
  parts: JsTemplatePart[];
};

function collectTemplateNodes(
  node: Node | null | undefined,
  bindings: Map<string, Node>,
  seen: Set<string>,
  functions: Set<string>,
  out: Node[],
): void {
  if (!node) return;

  if (isType(node, "TemplateLiteral")) {
    out.push(node);
    return;
  }

  if (isType(node, "Identifier")) {
    const name = nodeName(node);
    if (!name || seen.has(name)) return;
    const init = bindings.get(name);
    if (!init) return;
    seen.add(name);
    collectTemplateNodes(init, bindings, seen, functions, out);
    seen.delete(name);
    return;
  }

  if (
    isType(node, "ParenthesizedExpression") ||
    isType(node, "TSAsExpression") ||
    isType(node, "TSSatisfiesExpression") ||
    isType(node, "TSNonNullExpression") ||
    isType(node, "TSTypeAssertion") ||
    isType(node, "TypeCastExpression") ||
    isType(node, "JSXExpressionContainer")
  ) {
    collectTemplateNodes(asNode(node.expression), bindings, seen, functions, out);
    return;
  }

  if (isType(node, "LogicalExpression") || isType(node, "BinaryExpression")) {
    const operator = node.operator;
    if (operator === "||" || operator === "??" || operator === "&&") {
      collectTemplateNodes(asNode(node.left), bindings, seen, functions, out);
      collectTemplateNodes(asNode(node.right), bindings, seen, functions, out);
    }
    return;
  }

  if (isType(node, "ConditionalExpression")) {
    collectTemplateNodes(asNode(node.consequent), bindings, seen, functions, out);
    collectTemplateNodes(asNode(node.alternate), bindings, seen, functions, out);
    return;
  }

  if (isType(node, "ArrayExpression")) {
    const elements = node.elements;
    if (!Array.isArray(elements)) return;
    for (const element of elements) {
      if (isNode(element) && !isType(element, "SpreadElement")) {
        collectTemplateNodes(element, bindings, seen, functions, out);
      }
    }
    return;
  }

  if (isType(node, "ObjectExpression")) {
    const properties = node.properties;
    if (!Array.isArray(properties)) return;
    for (const property of properties) {
      if (!isNode(property)) continue;
      if (isType(property, "SpreadElement")) {
        collectTemplateNodes(asNode(property.argument), bindings, seen, functions, out);
      } else if (isType(property, "ObjectProperty")) {
        collectTemplateNodes(asNode(property.value), bindings, seen, functions, out);
      }
    }
    return;
  }

  if (isType(node, "CallExpression") || isType(node, "OptionalCallExpression")) {
    const callee = asNode(node.callee);
    const calleeName = callee && isType(callee, "Identifier") ? nodeName(callee) : null;
    if (!calleeName || !functions.has(calleeName)) return;
    const args = node.arguments;
    if (!Array.isArray(args)) return;
    for (const argument of args) {
      if (isNode(argument) && !isType(argument, "ArgumentPlaceholder")) {
        collectTemplateNodes(argument, bindings, seen, functions, out);
      }
    }
  }
}

/**
 * Template literals inside class attributes or class-helper calls, split into
 * their static parts. Used by `detect-conflicts-in-template-literals` so
 * escaped backticks and `${...}` expressions are handled by the real parser.
 */
export function collectJsTemplateClassSites(
  text: string,
  functions: Set<string> = VARIANT_CLASS_FUNCTIONS,
): JsTemplateSite[] | null {
  const program = parseProgram(text);
  if (!program) return null;

  const bindings = new Map<string, Node>();
  walk(program, (node) => {
    if (isType(node, "VariableDeclarator")) {
      const id = asNode(node.id);
      const init = asNode(node.init);
      if (id && isType(id, "Identifier") && typeof id.name === "string" && init) {
        bindings.set(id.name as string, init);
      }
    }
  });

  const templates = new Map<number, Node>();
  for (const { expression } of collectExpressions(program, functions)) {
    const found: Node[] = [];
    collectTemplateNodes(expression, bindings, new Set(), functions, found);
    for (const template of found) {
      const start = template.start ?? -1;
      if (start >= 0) templates.set(start, template);
    }
  }

  const sites: JsTemplateSite[] = [];
  for (const [start, template] of templates) {
    const parts: JsTemplatePart[] = [];
    for (const literal of templateQuasis(template)) {
      const { classes, ranges } = tokensFromLiteral(text, literal);
      if (classes.length === 0) continue;
      parts.push({ offset: literal.contentStart, classes, ranges });
    }
    if (parts.length > 0) sites.push({ offset: start, parts });
  }

  return sites.sort((a, b) => a.offset - b.offset);
}

export type JsxAttributeInfo = {
  tag: string;
  name: string;
  nameStart: number;
  kind: "boolean" | "string" | "object" | "expression";
  value?: string;
  valueStart?: number;
  valueEnd?: number;
  property?: string;
};

function objectFirstPropertyName(node: Node): string | undefined {
  const properties = node.properties;
  if (!Array.isArray(properties)) return undefined;
  for (const property of properties) {
    if (!isNode(property) || !isType(property, "ObjectProperty")) continue;
    if (property.computed === true) continue;
    const name = staticKeyName(asNode(property.key));
    if (name) return name;
  }
  return undefined;
}

/**
 * Intrinsic JSX attributes with literal/object details, parsed from the AST so
 * string literals holding HTML markup are never mistaken for JSX.
 */
export function collectJsxAttributes(text: string): JsxAttributeInfo[] | null {
  const program = parseProgram(text);
  if (!program) return null;

  const results: JsxAttributeInfo[] = [];
  walk(program, (node) => {
    if (!isType(node, "JSXOpeningElement")) return;
    const tag = jsxElementName(asNode(node.name));
    if (!tag) return;
    const attributes = node.attributes;
    if (!Array.isArray(attributes)) return;

    for (const attr of attributes) {
      if (!isNode(attr) || !isType(attr, "JSXAttribute")) continue;
      const name = jsxAttributeName(asNode(attr.name));
      if (!name) continue;
      const nameStart = attr.start ?? 0;
      const valueNode = asNode(attr.value);
      if (!valueNode) {
        results.push({ tag, name, nameStart, kind: "boolean" });
        continue;
      }
      if (isType(valueNode, "StringLiteral")) {
        const literal = stringLiteral(valueNode);
        if (literal) {
          results.push({
            tag,
            name,
            nameStart,
            kind: "string",
            value: literal.value,
            valueStart: literal.contentStart,
            valueEnd: literal.contentEnd,
          });
        }
        continue;
      }
      if (isType(valueNode, "JSXExpressionContainer")) {
        const expression = asNode(valueNode.expression);
        if (!expression || isType(expression, "JSXEmptyExpression")) continue;
        if (isType(expression, "StringLiteral")) {
          const literal = stringLiteral(expression);
          if (literal) {
            results.push({
              tag,
              name,
              nameStart,
              kind: "string",
              value: literal.value,
              valueStart: literal.contentStart,
              valueEnd: literal.contentEnd,
            });
          }
          continue;
        }
        if (isType(expression, "TemplateLiteral")) {
          const literals = templateQuasis(expression);
          if (literals.length === 1 && isType(expression, "TemplateLiteral")) {
            const expressions = expression.expressions;
            if (Array.isArray(expressions) && expressions.length === 0) {
              const literal = literals[0];
              results.push({
                tag,
                name,
                nameStart,
                kind: "string",
                value: literal.value,
                valueStart: literal.contentStart,
                valueEnd: literal.contentEnd,
              });
              continue;
            }
          }
        }
        if (isType(expression, "ObjectExpression")) {
          results.push({
            tag,
            name,
            nameStart,
            kind: "object",
            property: objectFirstPropertyName(expression),
          });
          continue;
        }
        results.push({ tag, name, nameStart, kind: "expression" });
      }
    }
  });

  return results;
}

export type JsDynamicExpression = {
  start: number;
  end: number;
  source: string;
};

/**
 * Dynamic class expressions in class attributes or class-helper calls, from
 * the AST so comments and string literals holding HTML are ignored.
 */
export function collectJsDynamicExpressions(
  text: string,
  functions: Set<string> = VARIANT_CLASS_FUNCTIONS,
): JsDynamicExpression[] | null {
  const program = parseProgram(text);
  if (!program) return null;

  const candidates: JsDynamicExpression[] = [];
  walk(program, (node) => {
    if (isType(node, "JSXOpeningElement")) {
      const attributes = node.attributes;
      if (!Array.isArray(attributes)) return;
      for (const attr of attributes) {
        if (!isNode(attr) || !isType(attr, "JSXAttribute")) continue;
        const name = jsxAttributeName(asNode(attr.name));
        if (!name || !CLASS_PROP_NAMES.has(name)) continue;
        const expression = attributeExpression(attr);
        if (!expression || isType(expression, "StringLiteral")) continue;
        const start = attr.start ?? expression.start ?? -1;
        const end = attr.end ?? expression.end ?? -1;
        if (start < 0 || end < start) continue;
        candidates.push({ start, end, source: text.slice(start, end) });
      }
      return;
    }

    if (isType(node, "CallExpression") || isType(node, "OptionalCallExpression")) {
      const callee = asNode(node.callee);
      const calleeName = callee && isType(callee, "Identifier") ? nodeName(callee) : null;
      if (!calleeName || !functions.has(calleeName)) return;
      const args = node.arguments;
      if (!Array.isArray(args)) return;
      const sources: string[] = [];
      for (const argument of args) {
        if (!isNode(argument) || isType(argument, "ArgumentPlaceholder")) continue;
        const start = argument.start ?? -1;
        const end = argument.end ?? -1;
        if (start >= 0 && end >= start) sources.push(text.slice(start, end));
      }
      if (sources.length === 0) return;
      const start = node.start ?? -1;
      const end = node.end ?? -1;
      if (start < 0 || end < start) return;
      candidates.push({ start, end, source: sources.join(" ") });
    }
  });

  candidates.sort((a, b) => a.start - b.start || b.end - b.start - (a.end - a.start));
  const kept: JsDynamicExpression[] = [];
  for (const candidate of candidates) {
    if (kept.some((existing) => candidate.start < existing.end && candidate.end > existing.start)) {
      continue;
    }
    kept.push(candidate);
  }
  return kept;
}
