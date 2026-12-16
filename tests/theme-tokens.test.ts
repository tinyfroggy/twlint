import { describe, it, expect, afterEach } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  readDeclaredColorTokens,
  readDeclaredScaleTokens,
  readDeclaredTheme,
  flattenColorScale,
} from "../src/core/theme-tokens.js";

const tempDirs: string[] = [];

function writeCss(name: string, css: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "twlinter-theme-"));
  tempDirs.push(dir);
  const file = path.join(dir, name);
  writeFileSync(file, css);
  return file;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("readDeclaredColorTokens", () => {
  it("collects --color-* tokens from @theme blocks", () => {
    const file = writeCss(
      "app.css",
      [
        '@import "tailwindcss";',
        "@theme {",
        "  --color-primary: oklch(0.6 0.2 250);",
        "  --color-muted-foreground: #666;",
        "}",
      ].join("\n"),
    );

    expect([...readDeclaredColorTokens([file])].sort()).toEqual(["muted-foreground", "primary"]);
  });

  it("ignores declarations outside @theme", () => {
    const file = writeCss(
      "app.css",
      ":root { --color-primary: #000; } @theme { --color-brand: #111; }",
    );

    expect([...readDeclaredColorTokens([file])]).toEqual(["brand"]);
  });

  it("honors `initial` resets in cascade order", () => {
    const file = writeCss(
      "app.css",
      "@theme { --color-brand: #111; --color-brand: initial; --color-keep: #222; }",
    );

    expect([...readDeclaredColorTokens([file])]).toEqual(["keep"]);
  });

  it("clears every token on `--color-*: initial`", () => {
    const file = writeCss(
      "app.css",
      "@theme { --color-brand: #111; --color-*: initial; --color-primary: #222; }",
    );

    expect([...readDeclaredColorTokens([file])]).toEqual(["primary"]);
  });

  it("ignores tokens declared inside packages", () => {
    const root = mkdtempSync(path.join(os.tmpdir(), "twlinter-pkg-"));
    tempDirs.push(root);
    const packageDir = path.join(root, "node_modules", "tailwindcss");
    mkdirSync(packageDir, { recursive: true });
    const file = path.join(packageDir, "theme.css");
    writeFileSync(file, "@theme { --color-red-500: #ef4444; }");

    expect(readDeclaredColorTokens([file]).size).toBe(0);
  });

  it("skips non-CSS entries", () => {
    expect(readDeclaredColorTokens(["/tmp/tailwind.config.js"]).size).toBe(0);
  });

  it("keeps scanning past braces and semicolons inside CSS strings, urls, and functions", () => {
    const file = writeCss(
      "app.css",
      [
        "@theme {",
        "  --color-a: #111;",
        '  --font-display: "Weird } name; still string";',
        "  --background-image: url(data:image/svg+xml;utf8,<svg>{}</svg>);",
        "  --shadow: var(--tw-shadow, rgb(0 0 0 / 50%));",
        "  /* comment with } and ; inside */",
        "  --color-b: oklch(0.6 0.2 250);",
        "}",
      ].join("\n"),
    );

    expect([...readDeclaredColorTokens([file])].sort()).toEqual(["a", "b"]);
    expect(readDeclaredScaleTokens([file]).spacingBase).toBeUndefined();
  });

  it("finds color declarations after a string containing braces and semicolons", () => {
    const file = writeCss(
      "app.css",
      '@theme { --font-sans: "Foo } ; bar"; --color-brand: #123456; }',
    );

    expect([...readDeclaredColorTokens([file])]).toEqual(["brand"]);
  });
});

describe("readDeclaredScaleTokens", () => {
  it("reads the spacing base and font sizes", () => {
    const file = writeCss(
      "app.css",
      [
        "@theme {",
        "  --spacing: 0.25rem;",
        "  --text-xs: 0.75rem;",
        "  --text-hero: 4rem/1.1;",
        "}",
      ].join("\n"),
    );

    const scales = readDeclaredScaleTokens([file]);
    expect(scales.spacingBase).toBe(4);
    expect([...scales.fontSizes.entries()].sort((a, b) => a[0] - b[0])).toEqual([
      [12, "xs"],
      [64, "hero"],
    ]);
  });

  it("accepts pixel values and ignores non-length ones", () => {
    const file = writeCss("app.css", "@theme { --spacing: 8px; --text-body: calc(1rem + 2px); }");

    const scales = readDeclaredScaleTokens([file]);
    expect(scales.spacingBase).toBe(8);
    expect(scales.fontSizes.size).toBe(0);
  });

  it("ignores tokens outside @theme and package CSS", () => {
    const root = mkdtempSync(path.join(os.tmpdir(), "twlinter-scale-pkg-"));
    tempDirs.push(root);
    const packageDir = path.join(root, "node_modules", "tailwindcss");
    mkdirSync(packageDir, { recursive: true });
    const packageFile = path.join(packageDir, "theme.css");
    writeFileSync(packageFile, "@theme { --spacing: 0.1rem; --text-sm: 0.875rem; }");

    const appFile = writeCss(
      "app.css",
      ":root { --spacing: 0.5rem; } @theme { --text-body: 1rem; }",
    );

    expect(readDeclaredScaleTokens([packageFile]).spacingBase).toBeUndefined();
    expect(readDeclaredScaleTokens([appFile]).spacingBase).toBeUndefined();
    expect([...readDeclaredScaleTokens([appFile]).fontSizes.keys()]).toEqual([16]);
  });

  it("resets a font size with `initial`", () => {
    const file = writeCss("app.css", "@theme { --text-brand: 2rem; --text-brand: initial; }");

    expect(readDeclaredScaleTokens([file]).fontSizes.size).toBe(0);
  });

  it("finds scale declarations after strings and nested parentheses", () => {
    const file = writeCss(
      "app.css",
      [
        "@theme {",
        '  --font-sans: "Inter; } fallback", ui-sans-serif;',
        "  --container-test: calc(min(100%, var(--x, 2rem)) + 1px);",
        "  --spacing: 0.25rem;",
        "  --text-body: 1rem/1.5;",
        "}",
      ].join("\n"),
    );

    const scales = readDeclaredScaleTokens([file]);
    expect(scales.spacingBase).toBe(4);
    expect(scales.fontSizes.get(16)).toBe("body");
  });
});

describe("readDeclaredTheme", () => {
  it("returns colors and scales from one pass", () => {
    const file = writeCss(
      "app.css",
      "@theme { --color-brand: #111; --spacing: 0.3rem; --text-hero: 3rem; }",
    );

    const { colors, scales } = readDeclaredTheme([file]);
    expect([...colors]).toEqual(["brand"]);
    expect(scales.spacingBase).toBeCloseTo(4.8);
    expect(scales.fontSizes.get(48)).toBe("hero");
  });
});

describe("flattenColorScale", () => {
  it("flattens nested scales and DEFAULT", () => {
    const colors = flattenColorScale({
      primary: { DEFAULT: "#111", foreground: "#fff" },
      red: { 500: "#f00" },
      brand: "#123456",
      scale: () => "#000",
    });

    expect([...colors.keys()].sort()).toEqual([
      "brand",
      "primary",
      "primary-foreground",
      "red-500",
    ]);
    expect(colors.get("primary")).toBe("#111");
  });
});
