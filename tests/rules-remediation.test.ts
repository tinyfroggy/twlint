import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { CUSTOM_RULES, runCustomRules } from "../src/custom-rules/index.js";
import {
  extractClassLists,
  extractElements,
  parseClassName,
  stripComments,
} from "../src/custom-rules/utils.js";
import {
  collectJsClassSites,
  clearJsParseCache,
  getJsParseCount,
  resetJsParseCount,
} from "../src/custom-rules/js-sites.js";
import {
  clearRuleExtractionCache,
  createRuleExtractionCache,
  getExtractionCacheStats,
  resetExtractionCacheStats,
} from "../src/custom-rules/index.js";
import { applyFixes } from "../src/core/apply-fixes.js";
import type { CustomRuleOptions } from "../src/custom-rules/index.js";

function run(rule: string, text: string, options?: CustomRuleOptions, filePath = "/test.tsx") {
  return CUSTOM_RULES[rule](text, filePath, options);
}

function colOf(text: string, target: string, occurrence = 0): number {
  let at = -1;
  let from = 0;
  for (let i = 0; i <= occurrence; i++) {
    at = text.indexOf(target, from);
    from = at + 1;
  }
  return at + 1;
}

describe("F-003/F-058 raw color attribute occurrence ranges", () => {
  it("reports fill and stroke with their own exact value ranges in HTML", () => {
    const text = '<svg fill="#71717a" stroke="#71717a" />';
    const options: CustomRuleOptions = {
      themeColors: new Set(["muted-foreground"]),
      resolveColor: () => "#71717a",
    };
    const diagnostics = run("no-raw-colors", text, options, "/icon.html");
    expect(diagnostics).toHaveLength(2);
    expect(diagnostics[0].fix?.range).toEqual([11, 18]);
    expect(diagnostics[1].fix?.range).toEqual([28, 35]);
  });

  it("does not point at an earlier attribute with the same value", () => {
    const text = '<svg aria-label="#ff0000" fill="#ff0000" />';
    const diagnostics = run(
      "no-raw-colors",
      text,
      { themeColors: new Set(["brand"]), resolveColor: () => "#ff0000" },
      "/icon.html",
    );
    expect(diagnostics).toHaveLength(1);
    const at = text.indexOf("#ff0000", 20);
    expect(diagnostics[0].fix?.range).toEqual([at, at + 7]);
  });

  it("fixes duplicate raw color attributes and class tokens in one pass", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "twlinter-rules-"));
    try {
      const file = path.join(dir, "icon.tsx");
      const source = '<svg fill="#71717a" stroke="#71717a" />';
      writeFileSync(file, source, "utf8");
      const options: CustomRuleOptions = {
        themeColors: new Set(["muted-foreground"]),
        resolveColor: () => "#71717a",
      };
      const diagnostics = run("no-raw-colors", source, options, file).map((d) => ({
        ...d,
        file: path.relative(process.cwd(), file),
      }));
      await applyFixes(diagnostics);
      expect(readFileSync(file, "utf8")).toBe(
        '<svg fill="var(--color-muted-foreground)" stroke="var(--color-muted-foreground)" />',
      );

      const jsx = '<div className="bg-zinc-500 bg-zinc-500" />';
      writeFileSync(file, jsx, "utf8");
      const classDiagnostics = run(
        "no-raw-colors",
        jsx,
        { themeColors: new Set(["muted-foreground"]), resolveColor: () => "#71717a" },
        file,
      ).map((d) => ({ ...d, file: path.relative(process.cwd(), file) }));
      expect(classDiagnostics).toHaveLength(2);
      await applyFixes(classDiagnostics);
      expect(readFileSync(file, "utf8")).toBe(
        '<div className="bg-muted-foreground bg-muted-foreground" />',
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("F-004 token range occurrence safety", () => {
  it("fixes the reported token, not an earlier substring token", () => {
    const text = '<div class="bg-red-500/50 bg-red-500"></div>';
    const diagnostics = run(
      "no-raw-colors",
      text,
      {
        noRawColors: { allow: ["*-500/50"] },
        themeColors: new Set(["primary"]),
        resolveColor: (name) => (name === "red-500" || name === "primary" ? "#ef4444" : null),
      },
      "/a.html",
    );
    expect(diagnostics).toHaveLength(1);
    expect(diagnostics[0].fix?.range).toEqual([26, 36]);
    expect(diagnostics[0].fix?.text).toBe("bg-primary");
  });

  it("fixes deprecated prefix-substring tokens individually", () => {
    const text = '<div class="shadow-sm shadow"></div>';
    const diagnostics = run("no-deprecated-classes", text, undefined, "/a.html");
    expect(diagnostics).toHaveLength(1);
    const at = text.lastIndexOf("shadow");
    expect(diagnostics[0].fix?.range).toEqual([at, at + 6]);
    expect(diagnostics[0].fix?.text).toBe("shadow-sm");
  });
});

describe("F-020/F-069 HTML/SVG attributes and contracts", () => {
  it("parses full hyphenated attribute names with value spans", () => {
    const elements = extractElements(
      '<svg stroke="#ef4444" stroke-width="2" stop-color="#000" data-color="#fff"></svg>',
    );
    const names = elements[0].entries.map((entry) => entry.name);
    expect(names).toContain("stroke");
    expect(names).toContain("stroke-width");
    expect(names).toContain("stop-color");
    expect(names).toContain("data-color");
    const stroke = elements[0].entries.find((entry) => entry.name === "stroke");
    expect(stroke?.literal?.value).toBe("#ef4444");
  });

  it("flags SVG color attrs regardless of order and ignores data-*", () => {
    const text =
      '<div data-color="#ef4444" data-fill="#ef4444"></div><svg stroke="#ef4444" stroke-width="2"></svg><svg stop-color="#ef4444"></svg>';
    const diagnostics = run("no-raw-colors", text, undefined, "/a.html");
    expect(diagnostics).toHaveLength(2);
    expect(diagnostics.some((d) => d.message.includes('stop-color="#ef4444"'))).toBe(true);
    expect(diagnostics.every((d) => !d.message.includes("data-"))).toBe(true);
  });

  it("accepts JSX camelCase and hyphenated SVG attributes", () => {
    const diagnostics = run(
      "no-raw-colors",
      '<svg stopColor="#ef4444" stroke="#ef4444" strokeWidth="2" />',
      undefined,
      "/a.tsx",
    );
    expect(diagnostics).toHaveLength(2);
  });

  it("applies component contracts to HTML/Vue class attributes", () => {
    const options: CustomRuleOptions = {
      noRawColors: {
        contracts: [
          { pattern: "^Badge$", allow: ["*-amber-500"], message: "Badge: {{className}}" },
        ],
      },
    };
    const html = '<Badge class="bg-amber-500"></Badge><div class="bg-amber-500"></div>';
    const htmlDiags = run("no-raw-colors", html, options, "/a.html");
    expect(htmlDiags).toHaveLength(1);
    expect(htmlDiags[0].message).toContain("bg-amber-500");
    expect(htmlDiags[0].message.startsWith("Badge:")).toBe(false);

    const vue = '<Badge class="bg-pink-500"></Badge><div class="bg-pink-500"></div>';
    const vueOptions: CustomRuleOptions = {
      noRawColors: { contracts: [{ pattern: "^Badge$", message: "Badge color: {{className}}" }] },
    };
    const vueDiags = run("no-raw-colors", vue, vueOptions, "/a.vue");
    expect(vueDiags).toHaveLength(2);
    expect(vueDiags.some((d) => d.message === "Badge color: bg-pink-500")).toBe(true);
  });
});

describe("F-022 duplicate occurrences in AST extraction", () => {
  it("preserves duplicate AST tokens with separate ranges", () => {
    const source = 'const x = clsx("p-4 p-4");';
    const [site] = collectJsClassSites(source);
    expect(site.classes).toEqual(["p-4", "p-4"]);
    expect(site.ranges).toHaveLength(2);
    expect(site.ranges[0][0]).toBeLessThan(site.ranges[1][0]);
  });

  it("reports duplicates from helper calls and fixes both occurrences", () => {
    const diagnostics = run("no-duplicate-utilities", 'cn("p-4 p-4")', undefined, "/a.ts");
    expect(diagnostics).toHaveLength(1);

    const deprecated = run(
      "no-deprecated-classes",
      'const x = clsx("shadow shadow");',
      undefined,
      "/a.ts",
    );
    expect(deprecated).toHaveLength(2);
    expect(deprecated[0].fix?.range).not.toEqual(deprecated[1].fix?.range);
    expect(deprecated.map((d) => d.fix?.text)).toEqual(["shadow-sm", "shadow-sm"]);
  });
});

describe("F-024 extraction and legacy rule consistency", () => {
  it("does not lint HTML inside JS strings", () => {
    const source = 'const html = \'<div class="p-4 p-4" style="color: red"></div>\';';
    expect(run("no-duplicate-utilities", source, undefined, "/a.ts")).toEqual([]);
    expect(run("no-raw-colors", source, undefined, "/a.ts")).toEqual([]);
    expect(run("no-inline-styles", source, undefined, "/a.ts")).toEqual([]);
    expect(run("require-static-classes", source, undefined, "/a.ts")).toEqual([]);
    expect(run("no-unnecessary-whitespace", source, undefined, "/a.ts")).toEqual([]);
  });

  it("handles negative/important/trailing-important identities", () => {
    expect(run("no-duplicate-utilities", '<div className="m-4 -m-4" />')).toEqual([]);
    expect(run("no-duplicate-utilities", '<div className="p-4 !p-4" />')).toEqual([]);
    expect(run("no-duplicate-utilities", '<div className="p-4 p-4!" />')).toEqual([]);
    expect(run("no-duplicate-utilities", '<div className="p-4! !p-4" />')).toHaveLength(1);
    expect(run("no-duplicate-utilities", '<div className="-m-4 -m-4" />')).toHaveLength(1);
  });

  it("keeps truncate and sr-only checks in variant scope", () => {
    expect(
      run(
        "prefer-truncate-shorthand",
        '<div className="hover:overflow-hidden text-ellipsis whitespace-nowrap" />',
      ),
    ).toEqual([]);
    const diag = run(
      "prefer-truncate-shorthand",
      '<div className="hover:overflow-hidden hover:text-ellipsis hover:whitespace-nowrap" />',
    );
    expect(diag[0].message).toContain("hover:truncate");
    expect(run("no-sr-only-display-conflict", '<div className="sr-only md:block" />')).toEqual([]);
    expect(
      run("no-sr-only-display-conflict", '<div className="md:sr-only md:block" />'),
    ).toHaveLength(1);
  });

  it("strips comments with apostrophes and ignores // in URLs", () => {
    expect(extractClassLists('<p>Don\'t</p>\n<!-- <div class="p-4 m-2"></div> -->')).toHaveLength(
      0,
    );
    expect(
      extractClassLists('<p>Visit https://example.com</p> <div className="p-4 p-4" />'),
    ).toHaveLength(1);
    expect(extractClassLists('<p>Don\'t</p> <!-- <div class="p-4 m-2"></div> -->')).toHaveLength(0);
    expect(stripComments('<p>Don\'t</p>\n<!-- <div class="p-4"></div> -->')).not.toContain("p-4");
  });

  it("marks parsed classes with trailing important", () => {
    const parsed = parseClassName("hover:bg-pink-500!");
    expect(parsed.base).toBe("bg-pink-500");
    expect(parsed.trailingImportant).toBe(true);
    expect(parsed.important).toBe(true);
  });
});

describe("F-028 no-magic-spacing variants and utilities", () => {
  it.each([
    ["md:hover:p-[18px]", "md:hover:p-4.5"],
    ["-mt-[18px]", "-mt-4.5"],
    ["!p-[18px]", "!p-4.5"],
    ["inset-[17px]", "inset-4.25"],
    ["size-[17px]", "size-4.25"],
    ["w-[17px]", "w-4.25"],
    ["basis-[17px]", "basis-4.25"],
    ["top-[17px]", "top-4.25"],
  ])("reports %s", (className, suggestion) => {
    const [diag] = run("no-magic-spacing", `<div className="${className}" />`);
    expect(diag?.message).toContain(`\`${suggestion}\``);
  });
});

describe("F-029/F-034 trailing important, theme scale, slash opacity", () => {
  it("preserves trailing important in no-raw-colors fixes and messages", () => {
    const options: CustomRuleOptions = {
      themeColors: new Set(["brand"]),
      resolveColor: (name) => (name === "pink-500" || name === "brand" ? "#ec4899" : null),
    };
    const [diag] = run("no-raw-colors", '<div className="bg-pink-500!" />', options);
    expect(diag.fix?.text).toBe("bg-brand!");
    const [variant] = run("no-raw-colors", '<div className="md:hover:bg-pink-500!" />', options);
    expect(variant.fix?.text).toBe("md:hover:bg-brand!");
  });

  it("counts leading, trailing, and variant-prefixed important utilities", () => {
    expect(run("no-important-abuse", '<div className="p-4! m-4! text-red-500!" />')).toHaveLength(
      1,
    );
    expect(
      run("no-important-abuse", '<div className="hover:!p-4 hover:!m-4 hover:!text-red-500" />'),
    ).toHaveLength(1);
  });

  it("keeps variants/negatives/important/opacity in prefer-theme-scale", () => {
    const negative = run("prefer-theme-scale", '<div className="-mt-[350px]" />')[0];
    expect(negative.message).toContain("`-mt-[350px]`");
    expect(negative.message).toContain("`-mt-87.5`");

    const variant = run("prefer-theme-scale", '<div className="hover:mt-[350px]!" />')[0];
    expect(variant.message).toContain("`hover:mt-[350px]!`");
    expect(variant.message).toContain("`hover:mt-87.5!`");

    const opacity = run("prefer-theme-scale", '<div className="mt-[350px]/2" />')[0];
    expect(opacity.message).toContain("`mt-87.5/2`");
  });

  it("uses the opacity utility prefix in prefer-slash-opacity examples", () => {
    for (const utility of ["text", "border", "placeholder"]) {
      const [diag] = run("prefer-slash-opacity", `<div className="${utility}-opacity-50" />`);
      expect(diag.message).toContain(`\`${utility}-black/50\``);
      expect(diag.message).not.toContain("`bg-black/50`");
    }
  });
});

describe("F-054 consistent-negative-arbitrary-values", () => {
  it("handles already-negative classes and decimals", () => {
    const already = run(
      "consistent-negative-arbitrary-values",
      '<div className="-mt-[-4px]" />',
    )[0];
    expect(already.message).toContain("`-mt-[4px]`");
    expect(already.message).not.toContain("--mt");

    const decimal = run(
      "consistent-negative-arbitrary-values",
      '<div className="mt-[-4.5px] hover:top-[-5px]!" />',
    );
    expect(decimal).toHaveLength(2);
    expect(decimal[0].message).toContain("`-mt-[4.5px]`");
    expect(decimal[1].message).toContain("`hover:-top-[5px]!`");
  });
});

describe("F-055 template literal conflicts", () => {
  it("compares full utility identity and supports helpers and escapes", () => {
    expect(
      run("detect-conflicts-in-template-literals", "<div className={`p-4 ${x} p-4`} />"),
    ).toHaveLength(1);
    expect(
      run("detect-conflicts-in-template-literals", "<div className={`m-4 ${x} -m-4`} />"),
    ).toEqual([]);
    expect(
      run("detect-conflicts-in-template-literals", "<div className={`p-4 ${x} !p-4`} />"),
    ).toEqual([]);
    expect(run("detect-conflicts-in-template-literals", "cn(`p-4 ${x} p-4`)")).toHaveLength(1);
    expect(
      run("detect-conflicts-in-template-literals", "<div className={`bg-\\` ${x} bg-red-500`} />"),
    ).toEqual([]);
  });
});

describe("F-056 diagnostic token columns", () => {
  it.each([
    ["no-duplicate-utilities", '<div className="p-4 m-2 p-4" />', "p-4", 1],
    [
      "prefer-truncate-shorthand",
      '<div className="overflow-hidden text-ellipsis whitespace-nowrap" />',
      "overflow-hidden",
      0,
    ],
    ["no-important-abuse", '<div className="!p-4 !m-4 !text-red-500" />', "!p-4", 0],
    ["no-sr-only-display-conflict", '<div className="sr-only block" />', "block", 0],
    ["consistent-negative-arbitrary-values", '<div className="top-[-5px]" />', "top-[-5px]", 0],
    ["require-flex-for-flex-utilities", '<div className="flex-col" />', "flex-col", 0],
    ["prefer-theme-scale", '<div className="mt-[16px]" />', "mt-[16px]", 0],
    ["no-magic-spacing", '<div className="ms-[17px]" />', "ms-[17px]", 0],
    ["prefer-design-tokens", '<div className="bg-[#121212]" />', "bg-[#121212]", 0],
    ["no-raw-colors", '<div className="bg-pink-500" />', "bg-pink-500", 0],
    ["no-deprecated-classes", '<div className="shadow" />', "shadow", 0],
    ["prefer-shorthand-spacing", '<div className="px-4 py-4" />', "px-4", 0],
    ["prefer-slash-opacity", '<div className="bg-black bg-opacity-50" />', "bg-opacity-50", 0],
    ["no-arbitrary-values", '<div className="p-[13px]" />', "p-[13px]", 0],
    ["prefer-logical-properties", '<div className="ml-4" />', "ml-4", 0],
    ["enforce-important-position", '<div className="!p-4" />', "!p-4", 0],
    ["enforce-variable-syntax", '<div className="bg-[var(--brand)]" />', "bg-[var(--brand)]", 0],
  ])("%s points at its token", (rule, text, token, occurrence) => {
    const [diag] = run(rule, text as string);
    expect(diag.line).toBe(1);
    expect(diag.column).toBe(colOf(text as string, token as string, occurrence as number));
  });
});

describe("F-062 per-file extraction cache", () => {
  beforeEach(() => {
    clearRuleExtractionCache();
    clearJsParseCache();
    resetJsParseCount();
    resetExtractionCacheStats();
  });

  afterEach(() => {
    clearRuleExtractionCache();
  });

  it("parses a JS/TS file once across all custom rules", () => {
    clearJsParseCache();
    resetJsParseCount();
    runCustomRules(
      '<div className="p-4 p-4 bg-red-500 shadow px-4 py-4" />',
      "/virtual/cache.tsx",
      { themeColors: new Set(["primary"]), resolveColor: () => "#000" },
    );
    expect(getJsParseCount()).toBe(1);
    expect(getExtractionCacheStats().hits).toBeGreaterThan(0);
  });

  it("memoizes class sites on an explicit cache", () => {
    const cache = createRuleExtractionCache('cn("p-4")', "/virtual/a.ts");
    const functions = new Set(["cn"]);
    const first = cache.classSites(functions);
    const second = cache.classSites(functions);
    expect(first).toBe(second);
    expect(first[0].classes).toEqual(["p-4"]);
  });
});

describe("F-068 no-duplicate-utilities identity", () => {
  it("distinguishes negative and important and detects trailing-important duplicates", () => {
    expect(run("no-duplicate-utilities", '<div className="m-4 -m-4" />')).toEqual([]);
    expect(run("no-duplicate-utilities", '<div className="p-4 !p-4" />')).toEqual([]);
    expect(run("no-duplicate-utilities", '<div className="p-4 p-4!" />')).toEqual([]);
    expect(run("no-duplicate-utilities", '<div className="p-4! p-4!" />')).toHaveLength(1);
    expect(run("no-duplicate-utilities", '<div className="md:p-4 md:p-4" />')).toHaveLength(1);
    expect(run("no-duplicate-utilities", '<div className="-m-4 -m-4" />')).toHaveLength(1);
  });
});

describe("F-075/F-095 policy matching and precedence", () => {
  it("matches base-scoped patterns on variants and important across rules", () => {
    expect(
      run("no-restricted-classes", '<div className="hover:bg-red-500 md:!bg-red-500" />', {
        noRestrictedClasses: { deny: ["bg-red-*"] },
      }),
    ).toHaveLength(2);

    const options: CustomRuleOptions = {
      noRawColors: { allow: ["*-amber-100"], deny: ["hover:bg-red-*"] },
      themeColors: new Set(["primary"]),
      resolveColor: () => "#f00",
    };
    const raw = run(
      "no-raw-colors",
      '<div className="hover:bg-amber-100 hover:bg-red-500" />',
      options,
    );
    expect(raw).toHaveLength(1);
    expect(raw[0].message).toContain("hover:bg-red-500");

    expect(
      run("no-arbitrary-values", '<div className="md:grid-cols-[1fr_2fr]" />', {
        noArbitraryValues: { allow: ["grid-cols-[*]"] },
      }),
    ).toEqual([]);
  });

  it("supports full-token patterns with variants", () => {
    const diagnostics = run(
      "no-restricted-classes",
      '<div className="hover:bg-red-500 bg-red-500" />',
      {
        noRestrictedClasses: { deny: ["hover:bg-red-*"] },
      },
    );
    expect(diagnostics).toHaveLength(1);
    expect(diagnostics[0].message).toContain("hover:bg-red-500");
  });

  it("lets deny take precedence in every policy rule", () => {
    expect(
      run("no-arbitrary-values", '<div className="p-[13px]" />', {
        noArbitraryValues: { allow: ["*"], deny: ["p-[*]"] },
      }),
    ).toHaveLength(1);
    expect(
      run("no-restricted-classes", '<div className="bg-red-500" />', {
        noRestrictedClasses: { allow: ["bg-red-500"], deny: ["bg-red-*"] },
      }),
    ).toHaveLength(1);
    expect(
      run("no-raw-colors", '<div className="bg-pink-500" />', {
        noRawColors: { allow: ["bg-pink-500"], deny: ["bg-pink-*"] },
      }),
    ).toHaveLength(1);
  });
});

describe("F-078/F-082 comments and duplicates", () => {
  it("ignores commented-out dynamic and inline styles", () => {
    expect(
      run(
        "require-static-classes",
        '// <div className={cn("bg-" + color)} />\n<div className={cn("bg-" + color)} />',
      ),
    ).toHaveLength(1);
    expect(
      run(
        "no-inline-styles",
        '// <div style={{ color: "red" }} />\n<div style={{ color: "red" }} />',
      ),
    ).toHaveLength(1);
  });

  it("produces one diagnostic for nested dynamic expressions", () => {
    const diags = run("require-static-classes", '<div className={cn("bg-" + color)} />');
    expect(diags).toHaveLength(1);
  });
});

describe("F-086 theme-aware guidance and prefix", () => {
  it("suggests an existing theme token with a fix", () => {
    const [diag] = run("prefer-design-tokens", '<div className="hover:bg-[#121212]!" />', {
      themeColors: new Set(["brand"]),
      resolveColor: (name) => (name === "brand" ? "#121212" : null),
    });
    expect(diag.message).toContain("hover:bg-brand!");
    expect(diag.fix?.text).toBe("hover:bg-brand!");
  });

  it("branches v3 theme guidance to tailwind.config/theme.extend", () => {
    const [tokens] = run("prefer-design-tokens", '<div className="bg-[#123456]" />', {
      tailwindVersion: 3,
    });
    expect(tokens.message).toContain("tailwind.config.js");
    expect(tokens.message).toContain("theme.extend.colors");

    const [raw] = run("no-raw-colors", '<div className="bg-pink-500" />', { tailwindVersion: 3 });
    expect(raw.message).toContain("theme.extend.colors");
  });

  it("preserves the project prefix in suggestions", () => {
    const [design] = run("prefer-design-tokens", '<div className="tw:bg-[#123456]" />', {
      prefix: "tw",
      themeColors: new Set(["brand"]),
      resolveColor: (name) => (name === "brand" ? "#123456" : null),
    });
    expect(design.fix?.text).toBe("tw:bg-brand");

    const [raw] = run("no-raw-colors", '<div className="tw:bg-pink-500" />', { prefix: "tw" });
    expect(raw.message).toContain("tw:bg-custom");
  });
});

describe("F-090 shorthand and conflict variant scope", () => {
  it("collapses size named values and ignores unrelated variant conflicts", () => {
    expect(run("prefer-shorthand-spacing", '<div className="w-full h-full" />')[0]?.fix?.text).toBe(
      "size-full",
    );
    expect(run("prefer-shorthand-spacing", '<div className="w-px h-px" />')[0]?.fix?.text).toBe(
      "size-px",
    );
    expect(
      run("prefer-shorthand-spacing", '<div className="md:p-8 px-4 py-4" />')[0]?.fix?.text,
    ).toBe("md:p-8 p-4");
  });
});

describe("F-091 Vue/Svelte bindings", () => {
  it("extracts static and dynamic literals without binding syntax tokens", () => {
    const vue = extractClassLists(
      '<div class="p-4" :class="{ \'bg-pink-500\': active }" class:dark="isDark"></div>',
    );
    const classes = vue.flatMap((site) => site.classes);
    expect(classes).toContain("p-4");
    expect(classes).toContain("bg-pink-500");
    expect(classes.some((token) => token.includes("{") || token.includes(":"))).toBe(false);

    expect(
      run(
        "no-duplicate-utilities",
        '<div class="p-4 p-4" :class="{ \'p-4 p-4\': active }" />',
        undefined,
        "/a.vue",
      ),
    ).toHaveLength(2);
  });

  it("handles Svelte class expressions and templates", () => {
    expect(
      run(
        "no-duplicate-utilities",
        '<div class={condition ? "p-4 p-4" : "m-2"} />',
        undefined,
        "/a.svelte",
      ),
    ).toHaveLength(1);
    expect(
      run("no-duplicate-utilities", "<div class={`p-4 p-4 ${extra}`} />", undefined, "/a.svelte"),
    ).toHaveLength(1);
  });
});

describe("F-096 color/variable syntax", () => {
  it("handles non-hex arbitrary colors, invalid hex lengths, and variants", () => {
    const diags = run(
      "prefer-design-tokens",
      '<div className="hover:bg-[#121212] bg-[#12345] bg-[rgb(255,0,0)] bg-[oklch(0.7_0.1_200)] bg-[var(--x)]" />',
    );
    expect(diags).toHaveLength(3);
    expect(diags[0].message).toContain("hover:bg-[#121212]");
    expect(diags.some((d) => d.message.includes("#12345"))).toBe(false);
  });

  it("handles var() fallbacks and typed variables", () => {
    const diags = run(
      "enforce-variable-syntax",
      '<div className="bg-[var(--x,red)] bg-[length:var(--x)] hover:text-[--fg]" />',
    );
    expect(diags.map((d) => d.fix?.text)).toEqual([
      "bg-(--x,red)",
      "bg-(length:--x)",
      "hover:text-(--fg)",
    ]);
  });
});

describe("F-104 CRLF and Prettier multiline whitespace", () => {
  it("preserves CRLF and pretty multiline indentation", () => {
    const [crlf] = run("no-unnecessary-whitespace", '<div class="p-4  \r\n   m-2"></div>');
    expect(crlf.fix?.text).toBe("p-4\r\n   m-2");
    const pretty = '<div className="\n  flex items-center gap-2\n  p-4 p-4\n  h-[350px]\n" />';
    expect(run("no-unnecessary-whitespace", pretty)).toEqual([]);
  });
});

describe("F-049 rule registry split", () => {
  it("registers every rule implementation from focused modules", () => {
    expect(Object.keys(CUSTOM_RULES)).toHaveLength(22);
    for (const check of Object.values(CUSTOM_RULES)) {
      expect(typeof check).toBe("function");
    }
  });
});
