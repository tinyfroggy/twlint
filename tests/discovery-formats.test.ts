import { describe, expect, it } from "vitest";

import {
  FORMAT_BY_EXTENSION,
  FORMAT_DESCRIPTORS,
  formatDescriptorFor,
  knownFormatExtensions,
  maskMarkdownProse,
} from "../src/discovery/formats.js";
import { mightContainTailwindClasses } from "../src/discovery/file-relevance.js";

const EXPECTED_CORE_FORMATS = [
  [".css", "css", "css", false],
  [".html", "markup", "html", false],
  [".astro", "markup", "astro", false],
  [".vue", "markup", "vue", false],
  [".svelte", "markup", "svelte", false],
  [".mdx", "markdown", "mdx", false],
  [".md", "markdown", "markdown", false],
  [".js", "script", "javascript", true],
  [".jsx", "script", "javascriptreact", true],
  [".ts", "script", "typescript", true],
  [".tsx", "script", "typescriptreact", true],
  [".mjs", "script", "javascript", true],
  [".cjs", "script", "javascript", true],
] as const;

describe("format descriptor registry", () => {
  it("declares unique normalized extensions", () => {
    const extensions = knownFormatExtensions();
    expect(new Set(extensions).size).toBe(extensions.length);
    for (const extension of extensions) {
      expect(extension).toMatch(/^\.[a-z0-9]+$/);
      expect(FORMAT_BY_EXTENSION.get(extension)?.extension).toBe(extension);
    }
  });

  it("maps core extensions to kind, language id, and AST support", () => {
    for (const [extension, kind, languageId, supportsAst] of EXPECTED_CORE_FORMATS) {
      const descriptor = formatDescriptorFor(`src/file${extension}`);
      expect(descriptor, extension).toBeDefined();
      expect(descriptor?.kind, extension).toBe(kind);
      expect(descriptor?.languageId, extension).toBe(languageId);
      expect(descriptor?.supportsAst, extension).toBe(supportsAst);
      expect(formatDescriptorFor(extension)).toBe(descriptor);
      expect(formatDescriptorFor(`FILE${extension.toUpperCase()}`)).toBe(descriptor);
    }
  });

  it("uses the shared descriptor relevance for every format", () => {
    for (const descriptor of FORMAT_DESCRIPTORS) {
      expect(descriptor.relevant(""), descriptor.extension).toBe(false);
      const sample =
        descriptor.kind === "css"
          ? ".x { @apply p-4; }"
          : descriptor.kind === "script"
            ? '<div className="p-4" />'
            : '<div class="p-4">';
      expect(descriptor.relevant(sample), descriptor.extension).toBe(true);
      expect(
        mightContainTailwindClasses(`file${descriptor.extension}`, sample),
        descriptor.extension,
      ).toBe(true);
    }
  });

  it("marks markdown formats as code-fence capable with offset-preserving masking", () => {
    const md = formatDescriptorFor(".md");
    expect(md?.codeFences).toBe(true);
    const text = 'Intro class="x"\n```tsx\n<div className="p-4" />\n```\nOutro';
    const masked = maskMarkdownProse(text);
    expect(masked.length).toBe(text.length);
    expect(masked).toContain('className="p-4"');
    expect(masked).not.toContain('Intro class="x"');
    expect(md?.extractText?.(text).length).toBe(text.length);
  });

  it("falls back to generic relevance for unknown extensions", () => {
    expect(formatDescriptorFor("data.yaml")).toBeUndefined();
    expect(mightContainTailwindClasses("data.yaml", '<div class="p-4">')).toBe(true);
    expect(mightContainTailwindClasses("data.yaml", "className: flex")).toBe(false);
  });
});
