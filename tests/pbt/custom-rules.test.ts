import { describe, it, expect } from "vitest";

import { CUSTOM_RULES } from "../../src/custom-rules/index.js";
import type { CustomRuleOptions } from "../../src/custom-rules/index.js";
import { extractClassLists, stripComments } from "../../src/custom-rules/utils.js";

function runRaw(text: string, options?: CustomRuleOptions) {
  return CUSTOM_RULES["no-raw-colors"](text, "/pbt.html", options);
}

describe("PBT rules: raw color attributes", () => {
  it("give every attribute occurrence its own exact value range", () => {
    for (const color of ["#ef4444", "#0f172a", "rgb(1, 2, 3)", "oklch(0.6 0.2 30)"]) {
      for (const order of ["fill/stroke", "stroke/fill"]) {
        const [first, second] = order.split("/");
        const text = `<svg ${first}="${color}" ${second}="${color}" />`;
        const diagnostics = runRaw(text, {
          themeColors: new Set(["brand"]),
          resolveColor: (name) => (name === "brand" ? color : null),
        });
        expect(diagnostics).toHaveLength(2);
        const ranges = diagnostics.map((d) => d.fix!.range);
        expect(new Set(ranges.map((r) => r.join(","))).size).toBe(2);
        for (const [start, end] of ranges) {
          expect(text.slice(start, end)).toBe(color);
        }
      }
    }
  });

  it("never target data-* attributes", () => {
    const text = '<div data-color="#ef4444" data-fill="#ef4444"></div>';
    expect(runRaw(text, {})).toEqual([]);
  });
});

describe("PBT rules: no-raw-colors fix ranges point at the reported class token", () => {
  it("targets the occurrence token, not an earlier substring token", () => {
    const pairs = [
      ["bg-red-500/50", "bg-red-500"],
      ["bg-red-50", "bg-red-500"],
      ["text-zinc-500/50", "text-zinc-500"],
    ];
    for (const [allowed, reported] of pairs) {
      const tokens = [allowed, reported, "p-4"];
      for (let i = 0; i < tokens.length; i++) {
        const rotated = [...tokens.slice(i), ...tokens.slice(0, i)];
        const text = `<div class="${rotated.join(" ")}"></div>`;
        const diagnostics = runRaw(text, {
          noRawColors: { allow: [allowed] },
          themeColors: new Set(["primary"]),
          resolveColor: (name) =>
            name === "red-500" || name === "primary" || name === "zinc-500" ? "#ef4444" : null,
        });
        for (const diagnostic of diagnostics) {
          if (!diagnostic.fix) continue;
          const [start, end] = diagnostic.fix.range;
          const slice = text.slice(start, end);
          expect(rotated).toContain(slice);
          const before = text[start - 1];
          const after = text[end];
          expect(before === " " || before === '"').toBe(true);
          expect(after === " " || after === '"').toBe(true);
        }
      }
    }
  });
});

describe("PBT rules: HTML comments remain ignored after prose quotes", () => {
  it("ignores comments for apostrophes, quotes, and backticks in prose", () => {
    const prefixes = ["", "'", '"', "`", "Don't", 'He said "hi"', "path `x"];
    for (const prefix of prefixes) {
      const text = `<p>${prefix}</p>\n<!-- <div class="p-4 m-2"></div> -->`;
      expect(extractClassLists(text)).toEqual([]);
      expect(stripComments(text)).not.toContain("p-4");
    }
  });

  it("keeps URL double slashes intact", () => {
    const text = '<p>https://example.com/a</p> <div class="p-4"></div>';
    const sites = extractClassLists(text);
    expect(sites).toHaveLength(1);
    expect(sites[0].classes).toEqual(["p-4"]);
    expect(stripComments(text)).toContain("https://example.com/a");
  });
});

describe("PBT rules: whitespace fixes preserve CRLF", () => {
  it("keeps CRLF terminators for multiline values", () => {
    for (const value of ["p-4  \r\n   m-2", "  p-4\t\r\n  m-2  ", "p-4\r\n  m-2  text-sm"]) {
      const text = `<div class="${value}"></div>`;
      const [diagnostic] = CUSTOM_RULES["no-unnecessary-whitespace"](text, "/pbt.html");
      if (!diagnostic?.fix) continue;
      expect(diagnostic.fix.text).not.toMatch(/(^|[^\r])\n/);
      expect(diagnostic.fix.text).toContain("\r\n");
    }
  });
});

describe("PBT rules: template literal modifiers are part of utility identity", () => {
  it("does not report conflicts when only modifiers differ", () => {
    const pairs = [
      ["m-4", "-m-4"],
      ["p-4", "!p-4"],
      ["p-4", "p-4!"],
      ["bg-red-500", "hover:bg-red-500"],
    ];
    for (const [a, b] of pairs) {
      const text = `<div className={\`${a} \${x} ${b}\`} />`;
      expect(CUSTOM_RULES["detect-conflicts-in-template-literals"](text, "/pbt.tsx")).toEqual([]);
    }
  });
});
