import { describe, it, expect } from "vitest";

import { DEFAULT_CLASS_FUNCTIONS } from "../src/constants.js";
import { maskMarkdownProse, mightContainTailwindClasses } from "../src/discovery/file-relevance.js";

describe("mightContainTailwindClasses", () => {
  it("detects className in JSX files", () => {
    expect(mightContainTailwindClasses("app.tsx", 'className="flex"')).toBe(true);
  });

  it("detects className in JS files", () => {
    expect(mightContainTailwindClasses("app.jsx", 'className="grid"')).toBe(true);
  });

  it("detects class= in HTML files", () => {
    expect(mightContainTailwindClasses("index.html", '<div class="flex">')).toBe(true);
  });

  it("detects class: in Svelte files", () => {
    expect(mightContainTailwindClasses("App.svelte", "<div class:flex>")).toBe(true);
  });

  it("detects @apply in CSS files", () => {
    expect(mightContainTailwindClasses("app.css", ".btn { @apply flex; }")).toBe(true);
  });

  it("detects tw` in TS files", () => {
    expect(mightContainTailwindClasses("app.ts", "tw`flex grid`")).toBe(true);
  });

  it("detects clsx and cva calls", () => {
    expect(mightContainTailwindClasses("utils.ts", 'clsx("flex")')).toBe(true);
    expect(mightContainTailwindClasses("styles.ts", 'cva("grid")')).toBe(true);
  });

  it("returns false for irrelevant files", () => {
    expect(mightContainTailwindClasses("app.ts", "const x = 1")).toBe(false);
  });

  it("returns false for unknown extensions", () => {
    expect(mightContainTailwindClasses("data.yaml", "className: flex")).toBe(false);
  });

  it("detects className in Astro files", () => {
    expect(mightContainTailwindClasses("page.astro", 'className="flex"')).toBe(true);
  });

  it("detects class= in MDX files", () => {
    expect(mightContainTailwindClasses("doc.mdx", '<div class="grid">')).toBe(true);
  });

  it("detects SVG color attributes without class attributes", () => {
    expect(mightContainTailwindClasses("icon.tsx", '<svg fill="#ec4899" />')).toBe(true);
    expect(mightContainTailwindClasses("icon.tsx", '<path stroke="red" />')).toBe(true);
    expect(mightContainTailwindClasses("icon.html", '<path stroke="red" />')).toBe(true);
  });

  it("detects every default class helper call", () => {
    for (const helper of DEFAULT_CLASS_FUNCTIONS) {
      expect(
        mightContainTailwindClasses("components/App.tsx", `${helper}("p-4")`),
        `${helper} call`,
      ).toBe(true);
      expect(
        mightContainTailwindClasses("components/App.tsx", `${helper} ("p-4")`),
        `${helper} spaced call`,
      ).toBe(true);
    }
  });

  it("detects inline style attributes for style-only files", () => {
    expect(mightContainTailwindClasses("page.html", '<div style="color: red">')).toBe(true);
    expect(mightContainTailwindClasses("page.tsx", '<div style={{ color: "red" }} />')).toBe(true);
    expect(mightContainTailwindClasses("page.vue", '<div :style="{ color: red }" />')).toBe(true);
    expect(mightContainTailwindClasses("page.svelte", '<div style="color: red" />')).toBe(true);
    expect(mightContainTailwindClasses("page.astro", '<div style="color: red" />')).toBe(true);
  });

  it("supports configured files with unknown extensions via generic markers", () => {
    expect(mightContainTailwindClasses("view.php", '<div class="flex">')).toBe(true);
    expect(mightContainTailwindClasses("README.md", '```html\n<div class="grid">\n```')).toBe(true);
    expect(mightContainTailwindClasses("view.erb", '<div class="flex">')).toBe(true);
    expect(mightContainTailwindClasses("data.yaml", "className: flex")).toBe(false);
    expect(mightContainTailwindClasses("plain.txt", "const x = 1")).toBe(false);
  });

  it("is rule-aware when enabled rule ids are supplied", () => {
    expect(
      mightContainTailwindClasses("page.html", '<div style="color: red">', {
        rules: ["no-inline-styles"],
      }),
    ).toBe(true);
    expect(
      mightContainTailwindClasses("page.html", '<div class="p-4">', {
        rules: ["no-inline-styles"],
      }),
    ).toBe(false);
    expect(
      mightContainTailwindClasses("icon.html", '<svg fill="red" />', {
        rules: ["no-inline-styles"],
      }),
    ).toBe(false);
    expect(
      mightContainTailwindClasses("icon.html", '<svg fill="red" />', {
        rules: ["no-raw-colors"],
      }),
    ).toBe(true);
    expect(mightContainTailwindClasses("page.html", '<div class="p-4">', { rules: [] })).toBe(
      false,
    );
  });

  it("masks markdown prose while preserving fenced code and offsets", () => {
    const text = [
      "Some prose mentions class= inline.",
      "",
      "```html",
      '<div class="grid">',
      "```",
    ].join("\n");
    const masked = maskMarkdownProse(text);
    expect(masked.length).toBe(text.length);
    expect(masked).toContain('<div class="grid">');
    expect(masked).not.toContain("Some prose mentions class=");
    expect(mightContainTailwindClasses("doc.md", text)).toBe(true);
    expect(mightContainTailwindClasses("doc.md", "Prose mentions class= but no markup.")).toBe(
      false,
    );
  });

  it("detects hyphenated SVG color attributes and style markers", () => {
    expect(mightContainTailwindClasses("icon.html", '<stop stop-color="#ec4899" />')).toBe(true);
    expect(mightContainTailwindClasses("icon.html", '<feFlood floodColor="red" />')).toBe(true);
  });
});
