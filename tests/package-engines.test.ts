import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";

const root = path.resolve(import.meta.dirname, "..");
const pkg = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8")) as {
  engines?: { node?: string };
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
};
const lock = JSON.parse(readFileSync(path.join(root, "package-lock.json"), "utf8")) as {
  packages: Record<
    string,
    {
      version?: string;
      engines?: { node?: string };
      dependencies?: Record<string, string>;
      optionalDependencies?: Record<string, string>;
    }
  >;
};

type Version = [number, number, number];

function parseVersion(value: string): Version {
  const match = value
    .trim()
    .replace(/^v/, "")
    .match(/^(\d+)(?:\.(\d+))?(?:\.(\d+))?/);
  if (!match) throw new Error(`invalid version ${value}`);
  return [Number(match[1]), Number(match[2] ?? 0), Number(match[3] ?? 0)];
}

function compare(a: Version, b: Version): number {
  for (let i = 0; i < 3; i++) {
    if (a[i]! !== b[i]!) return a[i]! < b[i]! ? -1 : 1;
  }
  return 0;
}

function satisfiesAlternative(version: Version, alternative: string): boolean {
  const tokens = alternative.trim().split(/\s+/).filter(Boolean);
  if (tokens.length === 0 || (tokens.length === 1 && (tokens[0] === "*" || tokens[0] === "x"))) {
    return true;
  }
  let index = 0;
  while (index < tokens.length) {
    const token = tokens[index]!;
    const operatorMatch = token.match(/^(>=|<=|>|<|\^|~|=)?(.*)$/);
    const operator = operatorMatch?.[1] ?? "=";
    const rawVersion = operatorMatch?.[2] ?? "";
    if (!rawVersion || rawVersion === "*" || rawVersion === "x") {
      index++;
      continue;
    }
    const target = parseVersion(rawVersion);
    if (operator === ">=") {
      if (compare(version, target) < 0) return false;
    } else if (operator === ">") {
      if (compare(version, target) <= 0) return false;
    } else if (operator === "<=") {
      if (compare(version, target) > 0) return false;
    } else if (operator === "<") {
      if (compare(version, target) >= 0) return false;
    } else if (operator === "^") {
      if (compare(version, target) < 0) return false;
      const upper: Version =
        target[0]! > 0
          ? [target[0]! + 1, 0, 0]
          : target[1]! > 0
            ? [0, target[1]! + 1, 0]
            : [0, 0, target[2]! + 1];
      if (compare(version, upper) >= 0) return false;
    } else if (operator === "~") {
      if (compare(version, target) < 0) return false;
      const upper: Version = [target[0]!, target[1]! + 1, 0];
      if (compare(version, upper) >= 0) return false;
    } else if (compare(version, target) !== 0) {
      return false;
    }
    index++;
  }
  return true;
}

function satisfies(version: Version, range: string): boolean {
  return range.split("||").some((alternative) => satisfiesAlternative(version, alternative));
}

function productionLockEntries(): Array<{ path: string; engines?: { node?: string } }> {
  const seen = new Set<string>();
  const entries: Array<{ path: string; engines?: { node?: string } }> = [];
  const resolve = (name: string, from: string): string | undefined => {
    let current = from;
    while (true) {
      const candidate = current ? `${current}/node_modules/${name}` : `node_modules/${name}`;
      if (lock.packages[candidate]) return candidate;
      if (!current) return undefined;
      const parent = current.lastIndexOf("/node_modules/");
      current = parent >= 0 ? current.slice(0, parent) : "";
    }
  };
  const visit = (name: string, from: string) => {
    const resolved = resolve(name, from);
    if (!resolved || seen.has(resolved)) return;
    seen.add(resolved);
    const entry = lock.packages[resolved]!;
    entries.push({ path: resolved, ...(entry.engines ? { engines: entry.engines } : {}) });
    for (const dependency of Object.keys(entry.dependencies ?? {})) visit(dependency, resolved);
    for (const dependency of Object.keys(entry.optionalDependencies ?? {})) {
      visit(dependency, resolved);
    }
  };
  for (const dependency of Object.keys(pkg.dependencies ?? {})) visit(dependency, "");
  return entries;
}

describe("Node engine compatibility", () => {
  it("declares Node >=20", () => {
    expect(pkg.engines?.node).toBe(">=20");
    expect(satisfies([20, 0, 0], pkg.engines!.node!)).toBe(true);
    expect(satisfies([18, 0, 0], pkg.engines!.node!)).toBe(false);
  });

  it("pins Node-20-compatible production and test tooling", () => {
    expect(pkg.dependencies?.["@babel/parser"]).toMatch(/^\^7\./);
    expect(lock.packages["node_modules/@babel/parser"]?.version).toMatch(/^7\./);
    expect(pkg.devDependencies?.vitest).toMatch(/^\^4\./);
    expect(lock.packages["node_modules/vitest"]?.version).toMatch(/^4\./);
    expect(pkg.devDependencies?.["@changesets/cli"]).toMatch(/^\^2\./);
    expect(lock.packages["node_modules/@changesets/cli"]?.version).toMatch(/^2\./);
    expect(satisfies([20, 0, 0], pkg.devDependencies?.vitest!.replace(/^\^/, ">=") ?? "")).toBe(
      true,
    );
  });

  it("every production dependency engine range allows Node 20", () => {
    const entries = productionLockEntries();
    expect(entries.length).toBeGreaterThan(5);
    const direct = new Set(
      Object.keys(pkg.dependencies ?? {}).map((name) => `node_modules/${name}`),
    );
    for (const pathName of direct)
      expect(entries.some((entry) => entry.path === pathName)).toBe(true);

    const node20: Version = [20, 0, 0];
    for (const entry of entries) {
      const range = entry.engines?.node;
      if (!range) continue;
      expect(
        satisfies(node20, range),
        `${entry.path} (${lock.packages[entry.path]?.version}) requires node ${range}, which excludes Node 20.0.0`,
      ).toBe(true);
    }
  });

  it("direct production and tooling packages installed in node_modules accept Node 20", () => {
    const node20: Version = [20, 19, 0];
    for (const name of [
      ...Object.keys(pkg.dependencies ?? {}),
      ...Object.keys(pkg.devDependencies ?? {}),
    ]) {
      let manifest: { engines?: { node?: string }; version?: string };
      try {
        manifest = JSON.parse(
          readFileSync(path.join(root, "node_modules", name, "package.json"), "utf8"),
        ) as { engines?: { node?: string }; version?: string };
      } catch {
        continue;
      }
      const range = manifest.engines?.node;
      if (range) {
        expect(satisfies(node20, range), `${name}@${manifest.version} requires node ${range}`).toBe(
          true,
        );
      }
    }
  });
});
