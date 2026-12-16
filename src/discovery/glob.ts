import { readdir, realpath, stat } from "node:fs/promises";
import path from "node:path";

/**
 * Minimal glob/file discovery replacing `fast-glob`.
 *
 * Supported syntax:
 * - recursive double-star walks from a `cwd`,
 * - `*`, `?`, character classes (including `[!a]` / `[^a]` negation),
 * - nested and escaped `{a,{b,c}}` brace alternatives compiled directly to a
 *   regular expression (no exponential brace expansion),
 * - backslash escaping (`\*` is a literal `*`),
 * - optional leading `./`,
 * - ignore patterns for directory segments and file extensions,
 * - `dot: false` semantics (skip dotfiles/directories),
 * - optional symlink traversal (off by default) with cycle protection.
 *
 * Node 20 is the minimum supported version, so `node:fs` glob helpers
 * (stable only on newer Node) are intentionally avoided.
 */

export type IgnoreLayer = {
  /** Absolute directory the ignore rules are scoped to. */
  dir: string;
  /**
   * Evaluate rules for a posix-style path relative to `dir`.
   * Returns `true` for ignored, `false` when a negated rule re-includes it,
   * or `null` when no rule matched.
   */
  evaluate(relativeToDirPosix: string, isDirectory: boolean): boolean | null;
};

export type FindFilesOptions = {
  cwd?: string;
  ignore?: string[];
  /** Skip dotfiles and dot-directories, matching `fast-glob` `dot: false`. */
  dot?: boolean;
  /** Return true to skip a path; gets a posix-style relative path and dir flag. */
  isIgnored?: (relativePosix: string, isDirectory: boolean) => boolean;
  /**
   * Follow symbolic links to files and directories. Defaults to `false`
   * (symlinks are skipped, the safe backwards-compatible behavior). When
   * enabled, directory cycles are detected via real paths and skipped.
   */
  followSymlinks?: boolean;
  /**
   * Optional loader for `.gitignore` rules in each traversed directory. When
   * supplied, nested `.gitignore` files are honored with Git scoping/precedence.
   */
  loadIgnoreLayer?: (absoluteDir: string) => Promise<IgnoreLayer | null>;
  /** Optional collection point for non-fatal discovery warnings. */
  warnings?: string[];
};

const GLOB_MAGIC = /[*?{}[\]]/;
const MAX_GLOB_CACHE = 4096;
const MAX_BRACE_DEPTH = 64;
const MAX_BRACE_ALTERNATIVES = 1024;

type CompileBudget = { alternatives: number };

type CacheStats = {
  compiles: number;
  hits: number;
};

const globRegExpCache = new Map<string, RegExp>();
const globCacheStats: CacheStats = { compiles: 0, hits: 0 };

/** Snapshot of glob compilation cache counters (used by regression tests). */
export function getGlobCacheStats(): CacheStats & { size: number } {
  return { ...globCacheStats, size: globRegExpCache.size };
}

/** Reset cache counters without clearing compiled patterns. */
export function resetGlobCacheStats(): void {
  globCacheStats.compiles = 0;
  globCacheStats.hits = 0;
}

/** Clear all cached compiled patterns (primarily for tests). */
export function clearGlobRegExpCache(): void {
  globRegExpCache.clear();
}

/** Exact file patterns bypass the walk, so also test their parent directories. */
function isIgnoredExact(relativePosix: string, isIgnored: FindFilesOptions["isIgnored"]): boolean {
  if (!isIgnored) return false;
  const parts = relativePosix.split("/");
  let prefix = "";
  for (let i = 0; i < parts.length - 1; i++) {
    prefix = prefix ? `${prefix}/${parts[i]}` : parts[i];
    if (isIgnored(prefix, true)) return true;
  }
  return isIgnored(relativePosix, false);
}

function toPosix(relativePath: string): string {
  return relativePath.split(path.sep).join("/");
}

function escapeRegExp(value: string): string {
  return value.replace(/[\\^$.*+?()[\]{}|]/g, "\\$&");
}

function escapeClassLiteral(value: string): string {
  return [...value]
    .map((ch) =>
      ch === "\\" || ch === "]" || ch === "[" || ch === "^" || ch === "-" ? `\\${ch}` : ch,
    )
    .join("");
}

function escapeClassEndpoint(value: string): string {
  return [...value]
    .map((ch) => (ch === "\\" || ch === "]" || ch === "[" || ch === "^" ? `\\${ch}` : ch))
    .join("");
}

function normalizePattern(pattern: string): string {
  let normalized = pattern;
  while (normalized.startsWith("./")) normalized = normalized.slice(2);
  return normalized;
}

const NodeType = {
  Char: "char",
  Slash: "slash",
  Star: "star",
  Question: "question",
  Class: "class",
  Alt: "alt",
} as const;

type GlobCharNode = { type: "char"; value: string };
type GlobSlashNode = { type: "slash" };
type GlobStarNode = { type: "star"; count: number };
type GlobQuestionNode = { type: "question" };
type GlobClassNode = { type: "class"; source: string };
type GlobAltNode = { type: "alt"; options: GlobNode[][] };
type GlobNode =
  | GlobCharNode
  | GlobSlashNode
  | GlobStarNode
  | GlobQuestionNode
  | GlobClassNode
  | GlobAltNode;

function isSlashNode(node: GlobNode | undefined): boolean {
  return node?.type === NodeType.Slash;
}

function skipClass(pattern: string, open: number, end: number): number {
  let i = open + 1;
  if (i < end && (pattern[i] === "!" || pattern[i] === "^")) i++;
  if (i < end && pattern[i] === "]") i++;
  while (i < end) {
    if (pattern[i] === "\\") {
      i += 2;
      continue;
    }
    if (pattern[i] === "]") return i + 1;
    i++;
  }
  return open + 1;
}

function findMatchingBrace(pattern: string, open: number, end: number): number {
  let depth = 1;
  let i = open + 1;
  while (i < end) {
    const ch = pattern[i];
    if (ch === "\\") {
      i += 2;
      continue;
    }
    if (ch === "[") {
      i = skipClass(pattern, i, end);
      continue;
    }
    if (ch === "{") depth++;
    if (ch === "}") {
      depth--;
      if (depth === 0) return i;
    }
    i++;
  }
  return -1;
}

function splitAlternatives(
  pattern: string,
  start: number,
  end: number,
): Array<[start: number, end: number]> {
  const parts: Array<[number, number]> = [];
  let depth = 0;
  let partStart = start;
  let i = start;
  while (i < end) {
    const ch = pattern[i];
    if (ch === "\\") {
      i += 2;
      continue;
    }
    if (ch === "[") {
      i = skipClass(pattern, i, end);
      continue;
    }
    if (ch === "{") depth++;
    else if (ch === "}") depth--;
    else if (ch === "," && depth === 0) {
      parts.push([partStart, i]);
      partStart = i + 1;
    }
    i++;
  }
  parts.push([partStart, end]);
  return parts;
}

type ClassToken = { char: string; escaped: boolean } | { hyphen: true };

function parseClassTokens(content: string): ClassToken[] {
  const tokens: ClassToken[] = [];
  let i = 0;
  while (i < content.length) {
    const ch = content[i]!;
    if (ch === "\\" && i + 1 < content.length) {
      tokens.push({ char: content[i + 1]!, escaped: true });
      i += 2;
      continue;
    }
    if (ch === "-") {
      tokens.push({ hyphen: true });
      i++;
      continue;
    }
    tokens.push({ char: ch, escaped: false });
    i++;
  }
  return tokens;
}

/**
 * Translate a glob `[...]` character class starting at `start` into a safe
 * regular-expression class source. Invalid ranges are treated as literal
 * hyphens instead of throwing a RegExp SyntaxError. Returns `null` when the
 * bracket does not form a usable class (the caller treats `[` literally).
 */
export function globCharacterClassToRegExp(
  pattern: string,
  start: number,
): { source: string; nextIndex: number } | null {
  if (pattern[start] !== "[") return null;
  let i = start + 1;
  if (i >= pattern.length) return null;

  let negated = false;
  if (pattern[i] === "!" || pattern[i] === "^") {
    negated = true;
    i++;
  }

  const contentStart = i;
  let close = -1;
  let j = i;
  // A `]` immediately after `[` or `[!` is a literal first character.
  if (j < pattern.length && pattern[j] === "]") j++;
  while (j < pattern.length) {
    if (pattern[j] === "\\") {
      j += 2;
      continue;
    }
    if (pattern[j] === "]") {
      close = j;
      break;
    }
    j++;
  }
  if (close === -1) return null;

  const content = pattern.slice(contentStart, close);
  if (content.length === 0) return null;

  const tokens = parseClassTokens(content);
  if (tokens.length === 0) return null;

  let body = "";
  let tokenIndex = 0;
  while (tokenIndex < tokens.length) {
    const token = tokens[tokenIndex]!;
    if ("hyphen" in token) {
      body += "\\-";
      tokenIndex++;
      continue;
    }

    const second = tokens[tokenIndex + 1];
    const third = tokens[tokenIndex + 2];
    if (second && "hyphen" in second && third && !("hyphen" in third)) {
      const from = token.char.codePointAt(0) ?? 0;
      const to = third.char.codePointAt(0) ?? 0;
      if (from <= to) {
        body += `${escapeClassEndpoint(token.char)}-${escapeClassEndpoint(third.char)}`;
      } else {
        // Malformed descending range such as [z-a]: treat the hyphen as a
        // literal character rather than handing an invalid class to RegExp.
        body += `${escapeClassLiteral(token.char)}\\-${escapeClassLiteral(third.char)}`;
      }
      tokenIndex += 3;
      continue;
    }

    body += escapeClassLiteral(token.char);
    tokenIndex++;
  }

  if (body.length === 0) return null;
  const prefix = negated ? "^/" : "";
  return { source: `[${prefix}${body}]`, nextIndex: close + 1 };
}

function collapseGlobstars(nodes: GlobNode[]): GlobNode[] {
  let i = 0;
  while (i + 2 < nodes.length) {
    const first = nodes[i]!;
    const second = nodes[i + 1]!;
    const third = nodes[i + 2]!;
    const startsSegment = i === 0 || isSlashNode(nodes[i - 1]);
    const endsSegment = i + 3 === nodes.length || isSlashNode(nodes[i + 3]);
    if (
      startsSegment &&
      first.type === NodeType.Star &&
      first.count >= 2 &&
      second.type === NodeType.Slash &&
      third.type === NodeType.Star &&
      third.count >= 2 &&
      endsSegment
    ) {
      // Collapse adjacent `**/**` path segments into one globstar.
      nodes.splice(i + 1, 2);
      continue;
    }
    i++;
  }
  return nodes;
}

function parseSequence(
  pattern: string,
  start: number,
  end: number,
  depth: number,
  budget: CompileBudget,
): GlobNode[] {
  const nodes: GlobNode[] = [];
  let i = start;

  while (i < end) {
    const ch = pattern[i]!;

    if (ch === "\\") {
      if (i + 1 < end) {
        nodes.push({ type: NodeType.Char, value: pattern[i + 1]! });
        i += 2;
      } else {
        nodes.push({ type: NodeType.Char, value: "\\" });
        i++;
      }
      continue;
    }

    if (ch === "/") {
      nodes.push({ type: NodeType.Slash });
      i++;
      continue;
    }

    if (ch === "{") {
      if (depth >= MAX_BRACE_DEPTH) {
        nodes.push({ type: NodeType.Char, value: "{" });
        i++;
        continue;
      }
      const close = findMatchingBrace(pattern, i, end);
      if (close === -1) {
        nodes.push({ type: NodeType.Char, value: "{" });
        i++;
        continue;
      }
      const parts = splitAlternatives(pattern, i + 1, close);
      if (parts.length === 1) {
        nodes.push({ type: NodeType.Char, value: "{" });
        nodes.push(...parseSequence(pattern, i + 1, close, depth + 1, budget));
        nodes.push({ type: NodeType.Char, value: "}" });
      } else {
        budget.alternatives += parts.length;
        if (budget.alternatives > MAX_BRACE_ALTERNATIVES) {
          throw new Error("Glob pattern has too many brace alternatives");
        }
        nodes.push({
          type: NodeType.Alt,
          options: parts.map(([partStart, partEnd]) =>
            parseSequence(pattern, partStart, partEnd, depth + 1, budget),
          ),
        });
      }
      i = close + 1;
      continue;
    }

    if (ch === "*") {
      let j = i;
      while (j < end && pattern[j] === "*") j++;
      nodes.push({ type: NodeType.Star, count: j - i });
      i = j;
      continue;
    }

    if (ch === "?") {
      nodes.push({ type: NodeType.Question });
      i++;
      continue;
    }

    if (ch === "[") {
      const cls = globCharacterClassToRegExp(pattern.slice(0, end), i);
      if (cls) {
        nodes.push({ type: NodeType.Class, source: cls.source });
        i += cls.nextIndex;
      } else {
        nodes.push({ type: NodeType.Char, value: "[" });
        i++;
      }
      continue;
    }

    nodes.push({ type: NodeType.Char, value: ch });
    i++;
  }

  return collapseGlobstars(nodes);
}

function emitSequence(nodes: GlobNode[], startBoundary: boolean, endBoundary: boolean): string {
  let out = "";
  let i = 0;

  while (i < nodes.length) {
    const node = nodes[i]!;

    if (node.type === NodeType.Slash) {
      out += "/";
      i++;
      continue;
    }

    if (node.type === NodeType.Char) {
      out += escapeRegExp(node.value);
      i++;
      continue;
    }

    if (node.type === NodeType.Question) {
      out += "[^/]";
      i++;
      continue;
    }

    if (node.type === NodeType.Class) {
      out += node.source;
      i++;
      continue;
    }

    if (node.type === NodeType.Alt) {
      const prevBoundary = i === 0 ? startBoundary : isSlashNode(nodes[i - 1]);
      const nextBoundary = i === nodes.length - 1 ? endBoundary : isSlashNode(nodes[i + 1]);
      out += "(?:";
      out += node.options
        .map((option) => emitSequence(option, prevBoundary, nextBoundary))
        .join("|");
      out += ")";
      i++;
      continue;
    }

    // Star run.
    const prevBoundary = i === 0 ? startBoundary : isSlashNode(nodes[i - 1]);
    const nextBoundary = i === nodes.length - 1 ? endBoundary : isSlashNode(nodes[i + 1]);

    if (node.count >= 2 && prevBoundary && nextBoundary) {
      const next = nodes[i + 1];
      if (next?.type === NodeType.Slash) {
        // Globstar directory segment: `**/` matches zero or more directories.
        out += "(?:[^/]+/)*";
        i += 2;
      } else {
        // Trailing globstar: matches everything below (after the emitted `/`).
        out += ".*";
        i++;
      }
      continue;
    }

    out += "[^/]*";
    i++;
  }

  return out;
}

function compileGlobSource(pattern: string): string {
  const normalized = normalizePattern(pattern);
  const nodes = parseSequence(normalized, 0, normalized.length, 0, { alternatives: 0 });
  return emitSequence(nodes, true, true);
}

/**
 * Convert a glob pattern to a RegExp matched against a posix-style relative
 * path. Compiles once per pattern and caches the RegExp; results never throw,
 * even for malformed bracket classes.
 */
export function globToRegExp(pattern: string): RegExp {
  const key = normalizePattern(pattern);
  const cached = globRegExpCache.get(key);
  if (cached) {
    globCacheStats.hits++;
    return cached;
  }

  globCacheStats.compiles++;
  let compiled: RegExp;
  try {
    const source = compileGlobSource(key);
    compiled = new RegExp(`^${source}$`);
  } catch {
    // Defensive fallback: match the pattern as a literal string.
    compiled = new RegExp(`^${escapeRegExp(key)}$`);
  }

  if (globRegExpCache.size >= MAX_GLOB_CACHE) globRegExpCache.clear();
  globRegExpCache.set(key, compiled);
  return compiled;
}

function matchesAnyPattern(relativePosix: string, patterns: string[]): boolean {
  for (const pattern of patterns) {
    if (globToRegExp(pattern).test(relativePosix)) return true;
  }
  return false;
}

/** Whether a posix-style relative path matches one glob pattern. */
export function matchesFilePattern(relativePosix: string, pattern: string): boolean {
  return globToRegExp(pattern).test(relativePosix);
}

function hasIgnoredSegment(
  absolutePath: string,
  cwd: string,
  ignoredSegments: Set<string>,
): boolean {
  const relative = path.relative(cwd, absolutePath);
  return relative.split(path.sep).some((segment) => ignoredSegments.has(segment));
}

function extractIgnoredSegments(ignore: string[]): Set<string> {
  const segments = new Set<string>();
  for (const pattern of ignore) {
    const normalized = normalizePattern(pattern);
    const match = /^\*\*\/([^/*?{}[\]]+)\/\*\*$/.exec(normalized);
    if (match?.[1]) segments.add(match[1]);
  }
  return segments;
}

function isIgnoredByLayers(
  layers: readonly IgnoreLayer[],
  absolutePath: string,
  isDirectory: boolean,
): boolean | null {
  for (let index = layers.length - 1; index >= 0; index--) {
    const layer = layers[index]!;
    const relative = path.relative(layer.dir, absolutePath);
    if (relative.length === 0 || relative.startsWith("..") || path.isAbsolute(relative)) {
      continue;
    }
    const result = layer.evaluate(toPosix(relative), isDirectory);
    if (result !== null) return result;
  }
  return null;
}

type WalkContext = {
  cwd: string;
  options: FindFilesOptions;
  ignoredSegments: Set<string>;
  getLayer: (absoluteDir: string) => Promise<IgnoreLayer | null>;
  visitedDirs: Set<string>;
  visitedSymlinks: Set<string>;
  out: string[];
};

async function walkDirectory(
  dir: string,
  layers: IgnoreLayer[],
  context: WalkContext,
  viaSymlink: boolean,
  ancestors: Set<string>,
): Promise<void> {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return;
  }

  let dirReal: string | null = null;
  try {
    dirReal = await realpath(dir);
  } catch {
    dirReal = null;
  }
  if (dirReal !== null) {
    if (ancestors.has(dirReal)) return;
    ancestors.add(dirReal);
  }

  try {
    const layer = entries.some((entry) => entry.name === ".gitignore")
      ? await context.getLayer(dir)
      : null;
    const activeLayers = layer ? [...layers, layer] : layers;

    // Process real entries before symlinks so canonical paths win over aliases
    // when both point at the same directory.
    const sorted = [...entries].sort((a, b) => {
      const aLink = a.isSymbolicLink() ? 1 : 0;
      const bLink = b.isSymbolicLink() ? 1 : 0;
      if (aLink !== bLink) return aLink - bLink;
      return a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
    });

    const { options } = context;
    const dot = options.dot ?? false;

    for (const entry of sorted) {
      const absolute = path.join(dir, entry.name);
      if (!dot && entry.name.startsWith(".")) continue;

      const relativePosix = toPosix(path.relative(context.cwd, absolute));
      const isSymlink = entry.isSymbolicLink();

      let isDirectory = entry.isDirectory();
      let isFile = entry.isFile();

      if (isSymlink) {
        if (!options.followSymlinks) continue;
        try {
          const target = await stat(absolute);
          isDirectory = target.isDirectory();
          isFile = target.isFile();
        } catch {
          // Broken symlink: skip.
          continue;
        }
        if (!isDirectory && !isFile) continue;
      } else if (!isDirectory && !isFile) {
        continue;
      }

      if (isDirectory) {
        if (context.ignoredSegments.has(entry.name)) continue;
        if (isIgnoredByLayers(activeLayers, absolute, true)) continue;
        if (options.isIgnored?.(relativePosix, true)) continue;

        let real: string;
        try {
          real = await realpath(absolute);
        } catch {
          continue;
        }
        if (ancestors.has(real)) continue;
        if (isSymlink) {
          if (context.visitedDirs.has(real) || context.visitedSymlinks.has(real)) continue;
          context.visitedSymlinks.add(real);
          await walkDirectory(absolute, activeLayers, context, true, ancestors);
        } else if (viaSymlink) {
          await walkDirectory(absolute, activeLayers, context, true, ancestors);
        } else {
          if (context.visitedDirs.has(real)) continue;
          context.visitedDirs.add(real);
          await walkDirectory(absolute, activeLayers, context, false, ancestors);
        }
        continue;
      }

      if (isFile) {
        if (context.ignoredSegments.has(entry.name)) continue;
        if (hasIgnoredSegment(absolute, context.cwd, context.ignoredSegments)) continue;
        if (options.ignore && matchesAnyPattern(relativePosix, options.ignore)) continue;
        if (isIgnoredByLayers(activeLayers, absolute, false)) continue;
        if (options.isIgnored?.(relativePosix, false)) continue;
        context.out.push(absolute);
      }
    }
  } finally {
    if (dirReal !== null) ancestors.delete(dirReal);
  }
}

async function layersForExactPath(
  absolutePath: string,
  context: WalkContext,
): Promise<{ layers: IgnoreLayer[]; ignoredAncestor: boolean }> {
  const layers: IgnoreLayer[] = [];
  const relative = path.relative(context.cwd, absolutePath);
  if (relative.length === 0 || relative.startsWith("..") || path.isAbsolute(relative)) {
    return { layers, ignoredAncestor: false };
  }

  const parts = relative.split(path.sep);
  let dir = context.cwd;
  const rootLayer = await context.getLayer(dir);
  if (rootLayer) layers.push(rootLayer);

  for (let index = 0; index < parts.length - 1; index++) {
    const name = parts[index]!;
    if (!(context.options.dot ?? false) && name.startsWith(".")) {
      return { layers, ignoredAncestor: true };
    }
    dir = path.join(dir, name);
    const ancestorAbs = dir;
    if (isIgnoredByLayers(layers, ancestorAbs, true) === true) {
      return { layers, ignoredAncestor: true };
    }
    if (context.ignoredSegments.has(name)) {
      return { layers, ignoredAncestor: true };
    }
    const nextLayer = await context.getLayer(dir);
    if (nextLayer) layers.push(nextLayer);
  }

  return { layers, ignoredAncestor: false };
}

/**
 * Find files under `cwd` matching `patterns` while respecting `ignore`.
 * Exact (non-magic) patterns resolve directly without a directory walk.
 */
export async function findFiles(
  patterns: string[],
  options: FindFilesOptions = {},
): Promise<string[]> {
  const cwd = path.resolve(options.cwd ?? process.cwd());
  const ignore = options.ignore ?? [];
  const dot = options.dot ?? false;
  const ignoredSegments = extractIgnoredSegments(ignore);

  const layerCache = new Map<string, Promise<IgnoreLayer | null>>();
  const getLayer = (absoluteDir: string): Promise<IgnoreLayer | null> => {
    if (!options.loadIgnoreLayer) return Promise.resolve(null);
    const key = path.resolve(absoluteDir);
    let pending = layerCache.get(key);
    if (!pending) {
      pending = options.loadIgnoreLayer(key).catch(() => null);
      layerCache.set(key, pending);
    }
    return pending;
  };

  const visitedDirs = new Set<string>();
  const visitedSymlinks = new Set<string>();
  try {
    visitedDirs.add(await realpath(cwd));
  } catch {
    // cwd may not exist; the walk will produce an empty result.
  }

  const context: WalkContext = {
    cwd,
    options: { ...options, dot },
    ignoredSegments,
    getLayer,
    visitedDirs,
    visitedSymlinks,
    out: [],
  };

  const exact: string[] = [];
  const globs: string[] = [];
  for (const pattern of patterns) {
    if (typeof pattern !== "string") continue;
    if (GLOB_MAGIC.test(pattern)) {
      globs.push(pattern);
    } else {
      exact.push(pattern);
    }
  }

  const found = new Set<string>();

  for (const pattern of exact) {
    const absolute = path.isAbsolute(pattern) ? pattern : path.join(cwd, pattern);
    let isFile = false;
    try {
      isFile = (await stat(absolute)).isFile();
    } catch {
      continue;
    }
    if (!isFile) continue;
    if (hasIgnoredSegment(absolute, cwd, ignoredSegments)) continue;

    const relativePosix = toPosix(path.relative(cwd, absolute));
    if (!dot && relativePosix.split("/").some((segment) => segment.startsWith("."))) {
      continue;
    }
    if (matchesAnyPattern(relativePosix, ignore)) continue;
    if (isIgnoredExact(relativePosix, options.isIgnored)) continue;

    if (options.loadIgnoreLayer) {
      const { layers, ignoredAncestor } = await layersForExactPath(absolute, context);
      if (ignoredAncestor) continue;
      if (isIgnoredByLayers(layers, absolute, false) === true) continue;
    }

    found.add(absolute);
  }

  if (globs.length > 0) {
    const rootLayers: IgnoreLayer[] = [];
    await walkDirectory(cwd, rootLayers, context, false, new Set());
    for (const absolute of context.out) {
      const relativePosix = toPosix(path.relative(cwd, absolute));
      if (matchesAnyPattern(relativePosix, globs)) found.add(absolute);
    }
  }

  return [...found].sort();
}
