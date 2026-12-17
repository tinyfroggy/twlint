import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
export const CLI_ENTRY = path.join(REPO_ROOT, "src", "cli.ts");
export const V4_FIXTURE = path.join(REPO_ROOT, "tests", "fixtures", "tw-v4-app");

export const DEFAULT_V4_CSS = '@import "tailwindcss";\n';
export const COLORED_V4_CSS =
  '@import "tailwindcss";\n@theme { --color-muted-foreground: #71717a; --color-primary: #ef4444; }\n';

const require = createRequire(import.meta.url);

export type TempTracker = {
  dir(prefix?: string): string;
  cleanup(): void;
};

export function createTempTracker(): TempTracker {
  const dirs: string[] = [];
  return {
    dir(prefix = "twlinter-verify-") {
      const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
      dirs.push(dir);
      return dir;
    },
    cleanup() {
      for (const dir of dirs.splice(0)) {
        try {
          rmSync(dir, { recursive: true, force: true });
        } catch {
          // Best effort cleanup; tests restore permissions in finally blocks.
        }
      }
    },
  };
}

export function writeProjectFile(root: string, relativePath: string, content: string): string {
  const filePath = path.join(root, relativePath);
  mkdirSync(path.dirname(filePath), { recursive: true });
  writeFileSync(filePath, content, "utf8");
  return filePath;
}

export function createV4Project(tracker: TempTracker, css = DEFAULT_V4_CSS): string {
  const dir = tracker.dir("twlinter-v4-");
  cpSync(path.join(V4_FIXTURE, "package.json"), path.join(dir, "package.json"));
  writeFileSync(path.join(dir, "app.css"), css, "utf8");
  return dir;
}

export function createV3Project(tracker: TempTracker): string {
  const dir = tracker.dir("twlinter-v3-");
  const v3Dir = path.dirname(require.resolve("tailwindcss-v3/package.json"));
  mkdirSync(path.join(dir, "node_modules"), { recursive: true });
  symlinkSync(v3Dir, path.join(dir, "node_modules", "tailwindcss"), "dir");
  writeFileSync(
    path.join(dir, "package.json"),
    JSON.stringify({
      name: "twlinter-verify-v3",
      private: true,
      devDependencies: { tailwindcss: "^3.4.0" },
    }),
  );
  writeFileSync(
    path.join(dir, "tailwind.config.js"),
    [
      "module.exports = {",
      '  content: ["./src/**/*.{ts,tsx}"],',
      "  theme: { extend: { colors: { brand: '#123456' } } },",
      "  plugins: [],",
      "};",
      "",
    ].join("\n"),
  );
  writeProjectFile(
    dir,
    "src/app.css",
    "@tailwind base;\n@tailwind components;\n@tailwind utilities;\n",
  );
  return dir;
}

export type RunOptions = {
  cwd?: string;
  env?: Record<string, string | undefined>;
  input?: string;
  timeout?: number;
};

export function runNode(args: string[], options: RunOptions = {}) {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const [key, value] of Object.entries(options.env ?? {})) {
    if (value === undefined) delete env[key];
    else env[key] = value;
  }
  const result = spawnSync(process.execPath, args, {
    cwd: options.cwd ?? REPO_ROOT,
    encoding: "utf8",
    env,
    ...(options.input !== undefined ? { input: options.input } : {}),
    timeout: options.timeout ?? 90_000,
  });
  if (result.error) throw result.error;
  return {
    status: result.status,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
  };
}

export function runCli(args: string[], options: RunOptions = {}) {
  return runNode(["--import", "tsx", CLI_ENTRY, ...args], options);
}

export function parseJson<T = Record<string, unknown>>(output: string): T {
  return JSON.parse(output) as T;
}

export function hasLanguageServiceSpec(specifiers: string[]): string[] {
  const heavy = ["@tailwindcss/language-service", "tailwindcss", "@babel/parser"];
  return specifiers.filter((specifier) =>
    heavy.some((target) => specifier === target || specifier.startsWith(`${target}/`)),
  );
}

export function readIfExists(filePath: string): string {
  return existsSync(filePath) ? readFileSync(filePath, "utf8") : "";
}
