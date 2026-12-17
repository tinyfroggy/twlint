import { describe, it, expect } from "vitest";

import { runCustomRules as runAllCustomRules } from "../src/custom-rules/index.js";
import { extractClassLists } from "../src/custom-rules/utils.js";
import type { CustomRuleOptions } from "../src/custom-rules/index.js";
import type { Diagnostic } from "../src/types.js";

function run(
  ruleIds: string[],
  text: string,
  options?: CustomRuleOptions,
  filePath = "/test.tsx",
): Diagnostic[] {
  return runAllCustomRules(text, filePath, options).filter((diagnostic) =>
    ruleIds.includes(diagnostic.rule),
  );
}

describe("comment stripping", () => {
  it("ignores class attributes in comments", () => {
    const sites = extractClassLists(`
      // <div className="p-4 p-4" />
      /* <div className="m-2 m-2" /> */
      <!-- <div class="gap-2 gap-2" /> -->
      <div className="p-4" />
    `);

    expect(sites).toHaveLength(1);
    expect(sites[0].classes).toEqual(["p-4"]);
  });

  it("keeps offsets stable after stripping", () => {
    const text = '// note\n<div className="p-4" />';
    const [site] = extractClassLists(text);
    expect(text.slice(site.offset)).toBe('className="p-4" />');
  });
});

describe("HTML inside JS strings", () => {
  it("does not lint HTML class attributes embedded in TS strings", () => {
    const diagnostics = run(
      ["no-deprecated-classes", "prefer-shorthand-spacing"],
      'const html = `<div class="shadow rounded px-4 py-4">x</div>`;',
      undefined,
      "/report.ts",
    );

    expect(diagnostics).toHaveLength(0);
  });
});

describe("theme-scale awareness", () => {
  it("scales spacing suggestions to a project `--spacing`", () => {
    const [diagnostic] = run(["prefer-theme-scale"], '<div className="p-[16px]" />', {
      spacingBase: 8,
    });
    expect(diagnostic?.message).toContain("`p-2`");
  });

  it("keeps the 4px default when no `--spacing` is declared", () => {
    const [diagnostic] = run(["prefer-theme-scale"], '<div className="p-[16px]" />');
    expect(diagnostic?.message).toContain("`p-4`");
  });

  it("uses a project `--text-*` token for an exact font size", () => {
    const [diagnostic] = run(["prefer-theme-scale"], '<div className="text-[64px]" />', {
      fontSizes: new Map([[64, "hero"]]),
    });
    expect(diagnostic?.message).toContain("project `text-hero`");
  });

  it("flags off-scale spacing relative to the project base", () => {
    const [diagnostic] = run(["no-magic-spacing"], '<div className="p-[18px]" />', {
      spacingBase: 8,
    });
    expect(diagnostic?.message).toContain("`p-2.25`");
  });
});

describe("no-deprecated-classes", () => {
  it("reports and fixes v4 removed utilities", () => {
    const [diagnostic] = run(
      ["no-deprecated-classes"],
      '<div className="shadow rounded flex-grow-0" />',
    );

    expect(diagnostic?.message).toContain("shadow-sm");
    expect(diagnostic?.fix?.text).toBe("shadow-sm");
  });

  it("preserves variants and important markers", () => {
    const [diagnostic] = run(["no-deprecated-classes"], '<div className="hover:!rounded" />');

    expect(diagnostic?.fix?.text).toBe("hover:!rounded-sm");
  });

  it("does nothing on Tailwind v3", () => {
    expect(
      run(["no-deprecated-classes"], '<div className="shadow" />', { tailwindVersion: 3 }),
    ).toEqual([]);
  });

  it("ignores v4 canonical classes", () => {
    expect(run(["no-deprecated-classes"], '<div className="shadow-sm rounded-xs" />')).toEqual([]);
  });
});

describe("prefer-shorthand-spacing", () => {
  it("collapses padding and margin pairs", () => {
    const [padding] = run(["prefer-shorthand-spacing"], '<div className="px-4 py-4" />');
    expect(padding?.fix?.text).toBe("p-4");

    const [margin] = run(["prefer-shorthand-spacing"], '<div className="mx-2 my-2" />');
    expect(margin?.fix?.text).toBe("m-2");
  });

  it("collapses size, gap, inset, and overflow pairs", () => {
    expect(run(["prefer-shorthand-spacing"], '<div className="w-4 h-4" />')[0]?.fix?.text).toBe(
      "size-4",
    );
    expect(
      run(["prefer-shorthand-spacing"], '<div className="gap-x-2 gap-y-2" />')[0]?.fix?.text,
    ).toBe("gap-2");
    expect(
      run(["prefer-shorthand-spacing"], '<div className="inset-x-0 inset-y-0" />')[0]?.fix?.text,
    ).toBe("inset-0");
    expect(
      run(
        ["prefer-shorthand-spacing"],
        '<div className="overflow-x-hidden overflow-y-hidden" />',
      )[0]?.fix?.text,
    ).toBe("overflow-hidden");
  });

  it("collapses all four sides into inset", () => {
    const [diagnostic] = run(
      ["prefer-shorthand-spacing"],
      '<div className="top-0 right-0 bottom-0 left-0" />',
    );
    expect(diagnostic?.fix?.text).toBe("inset-0");
  });

  it("keeps variants together", () => {
    const [diagnostic] = run(
      ["prefer-shorthand-spacing"],
      '<div className="md:px-4 md:py-4 lg:px-2" />',
    );
    expect(diagnostic?.fix?.text).toBe("md:p-4 lg:px-2");
  });

  it("does not fire when values differ or the shorthand exists", () => {
    expect(run(["prefer-shorthand-spacing"], '<div className="px-4 py-2" />')).toEqual([]);
    expect(run(["prefer-shorthand-spacing"], '<div className="p-2 px-4 py-4" />')).toEqual([]);
  });

  it("skips size on Tailwind v3", () => {
    expect(
      run(["prefer-shorthand-spacing"], '<div className="w-4 h-4" />', { tailwindVersion: 3 }),
    ).toEqual([]);
  });
});

describe("prefer-slash-opacity", () => {
  it("merges an opacity utility with its color", () => {
    const [diagnostic] = run(
      ["prefer-slash-opacity"],
      '<div className="bg-black bg-opacity-50" />',
    );
    expect(diagnostic?.fix?.text).toBe("bg-black/50");
  });

  it("handles other color utilities", () => {
    const [diagnostic] = run(
      ["prefer-slash-opacity"],
      '<div className="text-red-500 text-opacity-75" />',
    );
    expect(diagnostic?.fix?.text).toBe("text-red-500/75");
  });

  it("reports without a fix when the color is missing", () => {
    const [diagnostic] = run(["prefer-slash-opacity"], '<div className="bg-opacity-50" />');
    expect(diagnostic?.message).toContain("bg-black/50");
    expect(diagnostic?.fix).toBeUndefined();
  });

  it("drops the opacity utility at 100", () => {
    const [diagnostic] = run(
      ["prefer-slash-opacity"],
      '<div className="bg-black bg-opacity-100" />',
    );
    expect(diagnostic?.fix?.text).toBe("bg-black");
  });

  it("does nothing on Tailwind v3", () => {
    expect(
      run(["prefer-slash-opacity"], '<div className="bg-black bg-opacity-50" />', {
        tailwindVersion: 3,
      }),
    ).toEqual([]);
  });
});

describe("require-static-classes", () => {
  it("reports template-literal class construction", () => {
    const [diagnostic] = run(["require-static-classes"], "<div className={`bg-${color}-500`} />");
    expect(diagnostic?.message).toContain("bg-");
  });

  it("reports string concatenation", () => {
    const [diagnostic] = run(["require-static-classes"], '<div className={"p-" + size} />');
    expect(diagnostic?.message).toContain("p-");
  });

  it("reports helper calls with dynamic classes", () => {
    const [diagnostic] = run(["require-static-classes"], "<div className={cn(`text-${size}`)} />");
    expect(diagnostic?.message).toContain("text-");
  });

  it("accepts static templates and complete strings", () => {
    expect(run(["require-static-classes"], "<div className={`p-4 ${x}`} />")).toEqual([]);
    expect(
      run(["require-static-classes"], '<div className={condition ? "p-4" : "m-2"} />'),
    ).toEqual([]);
    expect(run(["require-static-classes"], '<div className={cn("p-4", x)} />')).toEqual([]);
  });
});

describe("no-arbitrary-values", () => {
  it("reports arbitrary values", () => {
    const [diagnostic] = run(["no-arbitrary-values"], '<div className="p-[13px]" />');
    expect(diagnostic?.message).toContain("p-[13px]");
  });

  it("honours allow patterns", () => {
    expect(
      run(["no-arbitrary-values"], '<div className="grid-cols-[1fr_2fr]" />', {
        noArbitraryValues: { allow: ["grid-cols-[*]"] },
      }),
    ).toEqual([]);
  });

  it("still reports denied patterns", () => {
    const [diagnostic] = run(["no-arbitrary-values"], '<div className="p-[13px]" />', {
      noArbitraryValues: { allow: ["*"], deny: ["p-[*]"] },
    });
    expect(diagnostic).toBeDefined();
  });
});

describe("prefer-logical-properties", () => {
  it("maps physical margins and padding", () => {
    expect(run(["prefer-logical-properties"], '<div className="ml-4" />')[0]?.fix?.text).toBe(
      "ms-4",
    );
    expect(run(["prefer-logical-properties"], '<div className="pr-2" />')[0]?.fix?.text).toBe(
      "pe-2",
    );
  });

  it("maps borders, corners, and text alignment", () => {
    expect(run(["prefer-logical-properties"], '<div className="border-l-2" />')[0]?.fix?.text).toBe(
      "border-s-2",
    );
    expect(
      run(["prefer-logical-properties"], '<div className="rounded-tl-lg" />')[0]?.fix?.text,
    ).toBe("rounded-ss-lg");
    expect(run(["prefer-logical-properties"], '<div className="text-left" />')[0]?.fix?.text).toBe(
      "text-start",
    );
  });

  it("keeps negative values and variants", () => {
    expect(run(["prefer-logical-properties"], '<div className="-left-4" />')[0]?.fix?.text).toBe(
      "-start-4",
    );
    expect(run(["prefer-logical-properties"], '<div className="md:ml-2" />')[0]?.fix?.text).toBe(
      "md:ms-2",
    );
  });

  it("leaves logical classes alone", () => {
    expect(run(["prefer-logical-properties"], '<div className="ms-4 ps-2 text-start" />')).toEqual(
      [],
    );
  });
});

describe("no-inline-styles", () => {
  it("reports JSX inline styles and names the property", () => {
    const [diagnostic] = run(["no-inline-styles"], "<div style={{ padding: 16 }} />");
    expect(diagnostic?.message).toContain("padding");
  });

  it("reports HTML style attributes", () => {
    const [diagnostic] = run(["no-inline-styles"], '<div style="color: red" />');
    expect(diagnostic?.message).toContain("color");
  });

  it("ignores class attributes", () => {
    expect(run(["no-inline-styles"], '<div className="p-4" />')).toEqual([]);
  });
});

describe("no-unnecessary-whitespace", () => {
  it("normalizes repeated and trailing spaces", () => {
    const [diagnostic] = run(["no-unnecessary-whitespace"], '<div className="p-4  text-sm " />');
    expect(diagnostic?.fix?.text).toBe("p-4 text-sm");
  });

  it("normalizes repeated spaces in multi-line class lists without fighting indentation", () => {
    const [diagnostic] = run(
      ["no-unnecessary-whitespace"],
      '<div className="\n  p-4   text-sm\n" />',
    );
    expect(diagnostic?.fix?.text).toBe("\n  p-4 text-sm\n");
  });

  it("accepts a clean class list", () => {
    expect(run(["no-unnecessary-whitespace"], '<div className="p-4 text-sm" />')).toEqual([]);
  });
});

describe("enforce-important-position", () => {
  it("moves the leading bang to the end on v4", () => {
    expect(run(["enforce-important-position"], '<div className="!p-4" />')[0]?.fix?.text).toBe(
      "p-4!",
    );
    expect(
      run(["enforce-important-position"], '<div className="hover:!bg-red-500" />')[0]?.fix?.text,
    ).toBe("hover:bg-red-500!");
  });

  it("moves a trailing bang to the front on v3", () => {
    expect(
      run(["enforce-important-position"], '<div className="p-4!" />', { tailwindVersion: 3 })[0]
        ?.fix?.text,
    ).toBe("!p-4");
  });

  it("accepts the canonical form", () => {
    expect(run(["enforce-important-position"], '<div className="p-4!" />')).toEqual([]);
  });
});

describe("enforce-variable-syntax", () => {
  it("rewrites var() and bare custom properties", () => {
    expect(
      run(["enforce-variable-syntax"], '<div className="bg-[var(--brand)]" />')[0]?.fix?.text,
    ).toBe("bg-(--brand)");
    expect(run(["enforce-variable-syntax"], '<div className="text-[--fg]" />')[0]?.fix?.text).toBe(
      "text-(--fg)",
    );
  });

  it("does nothing on Tailwind v3", () => {
    expect(
      run(["enforce-variable-syntax"], '<div className="bg-[var(--brand)]" />', {
        tailwindVersion: 3,
      }),
    ).toEqual([]);
  });
});

describe("no-restricted-classes", () => {
  it("reports denied patterns with a custom message", () => {
    const [diagnostic] = run(["no-restricted-classes"], '<div className="bg-red-500" />', {
      noRestrictedClasses: {
        deny: ["bg-red-*"],
        message: "Do not use {{className}}; use a semantic token.",
      },
    });
    expect(diagnostic?.message).toBe("Do not use bg-red-500; use a semantic token.");
  });

  it("does nothing without a deny list", () => {
    expect(run(["no-restricted-classes"], '<div className="bg-red-500" />')).toEqual([]);
  });

  it("lets deny take precedence over allow", () => {
    const diagnostics = run(["no-restricted-classes"], '<div className="bg-red-500" />', {
      noRestrictedClasses: { deny: ["bg-red-*"], allow: ["bg-red-500"] },
    });
    expect(diagnostics).toHaveLength(1);
    expect(diagnostics[0].message).toContain("bg-red-500");
  });
});
