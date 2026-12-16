import { readFileSync, existsSync } from "node:fs";
import path from "node:path";

import type { TwlinterConfig } from "./config.js";

const CONFIG_FILE_NAMES = ["twlinter.config.json", ".twlintrc.json", ".twlintrc", "twlinter.json"];

export type LoadedConfig = {
  config: TwlinterConfig | null;
  /** Absolute path of the file the config came from, if any. */
  path: string | null;
  /** Non-fatal notes (e.g. malformed package.json#twlinter shape). */
  warnings: string[];
};

function parseConfig(text: string, sourcePath: string): TwlinterConfig {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new Error(
      `could not parse ${sourcePath}: ${error instanceof Error ? error.message : error}`,
    );
  }

  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error(`${sourcePath} must contain a JSON object.`);
  }

  return parsed as TwlinterConfig;
}

function readPackageConfig(rootDir: string): LoadedConfig | null {
  const packagePath = path.join(rootDir, "package.json");
  if (!existsSync(packagePath)) return null;

  let manifest: unknown;
  try {
    manifest = JSON.parse(readFileSync(packagePath, "utf8"));
  } catch (error) {
    throw new Error(
      `could not parse ${packagePath}: ${error instanceof Error ? error.message : error}`,
    );
  }

  if (typeof manifest !== "object" || manifest === null || Array.isArray(manifest)) {
    throw new Error(`${packagePath} must contain a JSON object.`);
  }

  const config = (manifest as Record<string, unknown>).twlinter;
  if (config === undefined) return null;
  if (typeof config === "object" && config !== null && !Array.isArray(config)) {
    return { config: config as TwlinterConfig, path: packagePath, warnings: [] };
  }

  return {
    config: null,
    path: null,
    warnings: ["package.json#twlinter must be an object; ignoring it."],
  };
}

/**
 * Load the twlint config. An explicit `configPath` wins; otherwise the first
 * config file found in the project root, then `package.json#twlinter`.
 * Malformed JSON (including a malformed package.json) fails with the file
 * path so project setup errors are never misreported as missing dependencies.
 */
export function loadConfig(rootDir: string, configPath?: string): LoadedConfig {
  if (configPath) {
    const resolved = path.resolve(rootDir, configPath);
    if (!existsSync(resolved)) {
      throw new Error(`config file not found: ${resolved}`);
    }
    return {
      config: parseConfig(readFileSync(resolved, "utf8"), resolved),
      path: resolved,
      warnings: [],
    };
  }

  for (const name of CONFIG_FILE_NAMES) {
    const candidate = path.join(rootDir, name);
    if (existsSync(candidate)) {
      return {
        config: parseConfig(readFileSync(candidate, "utf8"), candidate),
        path: candidate,
        warnings: [],
      };
    }
  }

  return readPackageConfig(rootDir) ?? { config: null, path: null, warnings: [] };
}
