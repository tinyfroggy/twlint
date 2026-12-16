import { describe, it, expect } from "vitest";
import { TextDocument } from "../src/core/text-document.js";
import { mkdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { getUnknownClassDiagnostics, nearestClass } from "../src/core/unknown-classes.js";
import { loadDesignSystem } from "../src/adapters/tailwind-design-system.js";

function documentFor(text: string): TextDocument {
  return TextDocument.create("file:///test.tsx", "typescriptreact", 1, text);
}

function mockDesignSystem(known: string[]) {
  const names = new Set(known);
  return {
    candidatesToCss(classes: string[]) {
      return classes.map((className) => (names.has(className) ? ".x{}" : null));
    },
    getClassList() {
      return [...names].map((name) => [name, {}]);
    },
  };
}

describe("getUnknownClassDiagnostics", () => {
  it("reports a typo with a spelling suggestion", () => {
    const designSystem = mockDesignSystem(["flex", "flex-col", "p-4"]);

    const diagnostics = getUnknownClassDiagnostics(
      { v4: true },
      designSystem,
      documentFor('<div className="flex-cols p-4" />'),
      "/test.tsx",
    );

    expect(diagnostics).toHaveLength(1);
    expect(diagnostics[0].rule).toBe("no-unknown-classes");
    expect(diagnostics[0].severity).toBe("warning");
    expect(diagnostics[0].message).toContain("flex-cols");
    expect(diagnostics[0].message).toContain("flex-col");
  });

  it("ignores known classes and marker classes", () => {
    const designSystem = mockDesignSystem(["flex", "p-4"]);

    const diagnostics = getUnknownClassDiagnostics(
      { v4: true },
      designSystem,
      documentFor('<div className="group peer group/row flex p-4" />'),
      "/test.tsx",
    );

    expect(diagnostics).toHaveLength(0);
  });

  it("describes an unknown variant when the utility exists", () => {
    const designSystem = mockDesignSystem(["flex"]);

    const diagnostics = getUnknownClassDiagnostics(
      { v4: true },
      designSystem,
      documentFor('<div className="hovr:flex" />'),
      "/test.tsx",
    );

    expect(diagnostics).toHaveLength(1);
    expect(diagnostics[0].message).toContain("variant");
    expect(diagnostics[0].message).not.toContain("Did you mean");
  });

  it("reports a class with no close match without a suggestion", () => {
    const designSystem = mockDesignSystem(["flex"]);

    const diagnostics = getUnknownClassDiagnostics(
      { v4: true },
      designSystem,
      documentFor('<div className="rounded-huge" />'),
      "/test.tsx",
    );

    expect(diagnostics).toHaveLength(1);
    expect(diagnostics[0].message).toContain("rounded-huge");
    expect(diagnostics[0].message).not.toContain("Did you mean");
  });

  it("reports unknown classes passed through cn()", () => {
    const designSystem = mockDesignSystem(["flex", "flex-col", "p-4"]);

    const diagnostics = getUnknownClassDiagnostics(
      { v4: true },
      designSystem,
      documentFor('const a = cn("flex", cond && "flex-cols");'),
      "/test.tsx",
    );

    expect(diagnostics).toHaveLength(1);
    expect(diagnostics[0].message).toContain("flex-cols");
  });

  it("makes diagnostic paths relative to an explicit rootDir", () => {
    const designSystem = mockDesignSystem(["flex"]);

    const diagnostics = getUnknownClassDiagnostics(
      { v4: true },
      designSystem,
      documentFor('<div className="flex-cols" />'),
      "/tmp/project/src/app.tsx",
      { rootDir: "/tmp/project" },
    );

    expect(diagnostics).toHaveLength(1);
    expect(diagnostics[0].file).toBe("src/app.tsx");
  });

  it("reports unknown classes in className={cn(...)} and object keys", () => {
    const designSystem = mockDesignSystem(["flex", "flex-col", "p-4"]);

    const diagnostics = getUnknownClassDiagnostics(
      { v4: true },
      designSystem,
      documentFor('<div className={clsx({ "flex-cols": active }, "p-4")} />'),
      "/test.tsx",
    );

    expect(diagnostics.map((d) => d.message).join("\n")).toContain("flex-cols");
  });

  it("reports unknown classes in template literal static segments", () => {
    const designSystem = mockDesignSystem(["flex", "flex-col", "p-4"]);

    const diagnostics = getUnknownClassDiagnostics(
      { v4: true },
      designSystem,
      documentFor("const a = cn(`flex flex-cols p-4 ${dynamic}`);"),
      "/test.tsx",
    );

    expect(diagnostics).toHaveLength(1);
    expect(diagnostics[0].message).toContain("flex-cols");
  });

  it("ignores comparison operands inside cn()", () => {
    const designSystem = mockDesignSystem(["flex", "flex-col", "p-4"]);

    const diagnostics = getUnknownClassDiagnostics(
      { v4: true },
      designSystem,
      documentFor('const a = cn(tone === "destructive" && "flex-cols", "p-4");'),
      "/test.tsx",
    );

    expect(diagnostics).toHaveLength(1);
    expect(diagnostics[0].message).toContain("flex-cols");
    expect(diagnostics[0].message).not.toContain("destructive");
  });

  it("ignores strings inside nested calls and non-helper functions", () => {
    const designSystem = mockDesignSystem(["flex", "flex-col"]);

    const diagnostics = getUnknownClassDiagnostics(
      { v4: true },
      designSystem,
      documentFor(
        'const a = cn(format("yyyy-MM-dd"), "flex-cols"); const b = foo("rounded-huge");',
      ),
      "/test.tsx",
    );

    expect(diagnostics).toHaveLength(1);
    expect(diagnostics[0].message).toContain("flex-cols");
  });

  it("ignores HTML class attributes inside template literals in TS files", () => {
    const designSystem = mockDesignSystem(["flex"]);

    const diagnostics = getUnknownClassDiagnostics(
      { v4: true },
      designSystem,
      documentFor(
        'const html = `<style>.muted{color:#777}</style><p class="muted">x</p><div class="stats"></div>`;',
      ),
      "/report.ts",
    );

    expect(diagnostics).toHaveLength(0);
  });

  it("ignores class attributes split across string concatenation in TS files", () => {
    const designSystem = mockDesignSystem(["flex"]);

    const diagnostics = getUnknownClassDiagnostics(
      { v4: true },
      designSystem,
      documentFor(`const html = '<span class="sev ' + severity + '">' + label + '</span>';`),
      "/report.ts",
    );

    expect(diagnostics).toHaveLength(0);
  });

  it("falls back to the v3 JIT context when no design system is present", () => {
    const jitContext = {
      getClassOrder(classes: string[]) {
        return classes.map((className) => [className, className === "flex" ? 1n : null]);
      },
      getClassList() {
        return ["flex", "flex-col", "p-4"];
      },
    };

    const diagnostics = getUnknownClassDiagnostics(
      { v4: false, jitContext },
      undefined,
      documentFor('<div className="flex flex-cols" />'),
      "/test.tsx",
    );

    expect(diagnostics).toHaveLength(1);
    expect(diagnostics[0].message).toContain("flex-cols");
    expect(diagnostics[0].message).toContain("flex-col");
  });
});

describe("nearestClass suggestion indexing", () => {
  class CountingSet extends Set<string> {
    hasCalls = 0;
    iterations = 0;

    override has(value: string): boolean {
      this.hasCalls++;
      return super.has(value);
    }

    override [Symbol.iterator](): SetIterator<string> {
      this.iterations++;
      return super[Symbol.iterator]();
    }
  }

  function baselineNearestClass(token: string, known: Set<string>): string | null {
    const separator = token.indexOf(":");
    const prefix = separator === -1 ? "" : token.slice(0, separator + 1);
    const leaf = token.slice(prefix.length);
    if (known.has(leaf)) return null;

    const maxDistance = Math.max(1, Math.min(3, Math.floor(leaf.length / 3) + 1));
    const first = leaf[0];
    let best: string | null = null;
    let bestDistance = maxDistance + 1;

    for (const candidate of known) {
      if (candidate.length === 0 || candidate[0] !== first) continue;
      if (Math.abs(candidate.length - leaf.length) >= bestDistance) continue;
      const distance = levenshtein(leaf, candidate);
      if (distance < bestDistance) {
        best = candidate;
        bestDistance = distance;
      }
    }

    return best !== null && bestDistance <= maxDistance ? `${prefix}${best}` : null;
  }

  function levenshtein(a: string, b: string): number {
    let previous = Array.from({ length: b.length + 1 }, (_, index) => index);
    let current = Array.from({ length: b.length + 1 }, () => 0);
    for (let i = 1; i <= a.length; i++) {
      current[0] = i;
      for (let j = 1; j <= b.length; j++) {
        const substitution = a[i - 1] === b[j - 1] ? 0 : 1;
        current[j] = Math.min(previous[j] + 1, current[j - 1] + 1, previous[j - 1] + substitution);
      }
      [previous, current] = [current, previous];
    }
    return previous[b.length];
  }

  it("returns the same suggestions as a full scan across tokens and variants", () => {
    const known = new Set([
      "flex",
      "flex-col",
      "flex-row",
      "p-4",
      "px-4",
      "bg-red-500",
      "text-sm",
      "rounded-lg",
      "grid-cols-3",
    ]);
    const tokens = [
      "flex-cols",
      "flex-col",
      "hovr:flex-cols",
      "md:px-5",
      "bg-reed-500",
      "rounded-huge",
      "grdi-cols-3",
      "-flex-col",
      "unknownzzz",
    ];

    for (const token of tokens) {
      expect(nearestClass(token, known)).toBe(baselineNearestClass(token, known));
    }
  });

  it("caches buckets and suggestions per known set", () => {
    const known = new CountingSet(["flex", "flex-col", "p-4", "px-4"]);

    expect(nearestClass("flex-cols", known)).toBe("flex-col");
    expect(known.hasCalls).toBe(1);
    expect(known.iterations).toBe(1);

    // Suggestion cache hit: no bucket rebuild and no `has` check.
    expect(nearestClass("flex-cols", known)).toBe("flex-col");
    expect(known.hasCalls).toBe(1);
    expect(known.iterations).toBe(1);

    // A different token reuses the cached first-char buckets.
    expect(nearestClass("px-5", known)).toBe("px-4");
    expect(known.iterations).toBe(1);

    const other = new CountingSet(["solid", "solar"]);
    expect(nearestClass("flex-cols", other)).toBeNull();
    expect(nearestClass("soli", other)).toBe("solid");
  });

  it("bounds the suggestion cache", () => {
    const known = new CountingSet(["flex"]);
    expect(nearestClass("hass", known)).toBeNull();
    const hasCallsAfterFirst = known.hasCalls;

    for (let i = 0; i < 5005; i++) {
      nearestClass(`z${i.toString().padStart(4, "0")}q`, known);
    }
    expect(nearestClass("hass", known)).toBeNull();
    expect(known.hasCalls).toBeGreaterThan(hasCallsAfterFirst);
  });
});

describe("getUnknownClassDiagnostics against a real design system", () => {
  const cssEntry = path.join(process.cwd(), "tests/fixtures/tw-v4-app/src/app.css");

  it("flags classes Tailwind cannot generate and passes real ones", async () => {
    const { designSystem } = await loadDesignSystem(cssEntry);

    const diagnostics = getUnknownClassDiagnostics(
      { v4: true },
      designSystem,
      documentFor('<div className="flex flex-col rounded-lg flex-cols rounded-huge hovr:flex" />'),
      cssEntry,
    );

    const messages = diagnostics.map((diagnostic) => diagnostic.message);
    expect(diagnostics).toHaveLength(3);
    expect(messages.some((message) => message.includes("flex-cols"))).toBe(true);
    expect(messages.some((message) => message.includes("rounded-huge"))).toBe(true);
    expect(messages.some((message) => message.includes("hovr:flex"))).toBe(true);
    expect(messages.some((message) => message.includes("flex-col "))).toBe(false);
  });

  it("accepts custom classes and @utility names from the project CSS", async () => {
    const dir = path.join(os.tmpdir(), `tw-unknown-css-${Math.random().toString(36).slice(2)}`);
    await mkdir(dir, { recursive: true });

    try {
      const cssEntry = path.join(dir, "app.css");
      await writeFile(
        cssEntry,
        [
          '@import "tailwindcss";',
          "@utility tap-target { min-height: 44px; }",
          ".legacy-card { border: 1px solid var(--color-border); }",
        ].join("\n"),
        "utf8",
      );

      const { designSystem, dependencyPaths } = await loadDesignSystem(cssEntry);

      const diagnostics = getUnknownClassDiagnostics(
        { v4: true },
        designSystem,
        documentFor('<div className="tap-target legacy-card flex-cols" />'),
        cssEntry,
        { dependencyPaths },
      );

      expect(diagnostics).toHaveLength(1);
      expect(diagnostics[0].message).toContain("flex-cols");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
