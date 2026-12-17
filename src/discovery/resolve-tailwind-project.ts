import { readFileSync, existsSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";

import { findFiles } from "./glob.js";

import { resolveCssEntry } from "./resolve-css-entry.js";

import type { CssEntryOptions } from "./resolve-css-entry.js";

const CONFIG_FILE_NAMES = [
  "tailwind.config.ts",
  "tailwind.config.mts",
  "tailwind.config.cts",
  "tailwind.config.js",
  "tailwind.config.mjs",
  "tailwind.config.cjs",
];

export type TailwindProject =
  | { version: 4; rootDir: string; cssEntry: string }
  | { version: 3; rootDir: string; tailwindDir: string; configPath: string | null };

export type InstalledTailwind = {
  version: string;
  major: number;
  directory: string;
};

export type TailwindResolution =
  | { ok: true; installed: InstalledTailwind }
  | {
      ok: false;
      reason: "not-found" | "invalid-package-json" | "resolution-error";
      message: string;
    };

export type ResolveTailwindProjectOptions = {
  /** Explicit Tailwind v4 CSS entry path. */
  cssEntry?: string;
  /** Optional collection point for non-fatal CSS resolution warnings. */
  warnings?: string[];
  /** Already-discovered files from the same scan (avoids a second tree walk). */
  candidates?: string[];
};

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Parse the project's own package.json so malformed manifests get a clear cause. */
function checkRootPackageJson(rootDir: string): { ok: true } | { ok: false; message: string } {
  const packagePath = path.join(rootDir, "package.json");
  if (!existsSync(packagePath)) return { ok: true };
  try {
    const parsed: unknown = JSON.parse(readFileSync(packagePath, "utf8"));
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      return { ok: false, message: `Cannot parse ${packagePath}: expected a JSON object` };
    }
    return { ok: true };
  } catch (error) {
    return { ok: false, message: `Cannot parse ${packagePath}: ${errorMessage(error)}` };
  }
}

export function resolveInstalledTailwindDetailed(rootDir: string): TailwindResolution {
  const packageCheck = checkRootPackageJson(rootDir);
  if (!packageCheck.ok) {
    return { ok: false, reason: "invalid-package-json", message: packageCheck.message };
  }

  const projectRequire = createRequire(path.join(rootDir, "__twlinter__.js"));

  let packagePath: string;
  try {
    packagePath = projectRequire.resolve("tailwindcss/package.json");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    if (code === "MODULE_NOT_FOUND") {
      return { ok: false, reason: "not-found", message: errorMessage(error) };
    }
    return { ok: false, reason: "resolution-error", message: errorMessage(error) };
  }

  let manifest: unknown;
  try {
    manifest = projectRequire(packagePath);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    if (code === "ERR_INVALID_PACKAGE_CONFIG" || error instanceof SyntaxError) {
      return {
        ok: false,
        reason: "invalid-package-json",
        message: `Cannot parse ${packagePath}: ${errorMessage(error)}`,
      };
    }
    return { ok: false, reason: "resolution-error", message: errorMessage(error) };
  }

  const version =
    typeof manifest === "object" && manifest !== null
      ? (manifest as { version?: unknown }).version
      : undefined;
  if (typeof version !== "string") {
    return {
      ok: false,
      reason: "invalid-package-json",
      message: `Missing or invalid version in ${packagePath}`,
    };
  }

  const major = Number.parseInt(version.split(".")[0] ?? "", 10);
  if (!Number.isInteger(major)) {
    return {
      ok: false,
      reason: "invalid-package-json",
      message: `Invalid Tailwind CSS version "${version}" in ${packagePath}`,
    };
  }

  return {
    ok: true,
    installed: { version, major, directory: path.dirname(packagePath) },
  };
}

export function resolveInstalledTailwind(rootDir: string): InstalledTailwind | null {
  const resolution = resolveInstalledTailwindDetailed(rootDir);
  return resolution.ok ? resolution.installed : null;
}

export async function resolveTailwindProject(
  rootDir: string,
  options: ResolveTailwindProjectOptions = {},
): Promise<TailwindProject> {
  const root = path.resolve(rootDir);
  const cssOptions: CssEntryOptions = {};
  if (options.cssEntry !== undefined) cssOptions.cssEntry = options.cssEntry;
  if (options.warnings !== undefined) cssOptions.warnings = options.warnings;
  if (options.candidates !== undefined) cssOptions.candidates = options.candidates;

  const resolution = resolveInstalledTailwindDetailed(root);

  if (resolution.ok) {
    const installed = resolution.installed;
    if (installed.major === 4) {
      return { version: 4, rootDir: root, cssEntry: await resolveCssEntry(root, cssOptions) };
    }
    if (installed.major === 3) {
      return {
        version: 3,
        rootDir: root,
        tailwindDir: installed.directory,
        configPath: await resolveTailwindConfig(root),
      };
    }
    throw new Error(
      `Unsupported Tailwind CSS version: ${installed.version}. twlinter supports Tailwind CSS v3 and v4.`,
    );
  }

  if (resolution.reason !== "not-found") {
    throw new Error(`Could not resolve Tailwind CSS from ${root}: ${resolution.message}`);
  }

  try {
    return { version: 4, rootDir: root, cssEntry: await resolveCssEntry(root, cssOptions) };
  } catch (error) {
    if (await resolveTailwindConfig(root)) {
      throw new Error(
        "Found a Tailwind CSS config but `tailwindcss` is not installed. Install Tailwind CSS v3 to lint this project.",
      );
    }
    throw error;
  }
}

export async function resolveTailwindConfig(rootDir: string): Promise<string | null> {
  const candidates = await findFiles(CONFIG_FILE_NAMES, {
    cwd: rootDir,
    dot: false,
  });

  if (candidates.length === 0) {
    return null;
  }

  for (const name of CONFIG_FILE_NAMES) {
    const preferred = candidates.find((candidate) => path.basename(candidate) === name);
    if (preferred) {
      return preferred;
    }
  }

  return candidates[0];
}
