import { describe, it, expect } from "vitest";

import { createSuppressionMatcher, filterSuppressed } from "../src/core/suppressions.js";
import type { Diagnostic } from "../src/types.js";

function diagnostic(line: number, rule = "no-raw-colors"): Diagnostic {
  return {
    file: "src/app.tsx",
    line,
    column: 1,
    rule,
    severity: "warning",
    message: "",
    source: "tw",
  };
}

describe("inline suppressions", () => {
  it("suppresses the next line for the listed rules", () => {
    const text = [
      "// twlint-disable-next-line no-raw-colors",
      '<div className="bg-[#fff]" />',
    ].join("\n");
    const matches = createSuppressionMatcher(text);

    expect(matches(2, "no-raw-colors")).toBe(true);
    expect(matches(2, "prefer-theme-scale")).toBe(false);
    expect(matches(1, "no-raw-colors")).toBe(false);
  });

  it("suppresses every rule when no ids are listed", () => {
    const text = ["// twlint-disable-next-line", '<div className="p-[13px]" />'].join("\n");
    const matches = createSuppressionMatcher(text);

    expect(matches(2, "no-arbitrary-values")).toBe(true);
    expect(matches(2, "no-magic-spacing")).toBe(true);
  });

  it("supports disable-line and multiple ids", () => {
    const text =
      '<div className="p-[13px]" /> // twlint-disable-line no-magic-spacing, no-arbitrary-values';
    const matches = createSuppressionMatcher(text);

    expect(matches(1, "no-magic-spacing")).toBe(true);
    expect(matches(1, "no-arbitrary-values")).toBe(true);
    expect(matches(1, "no-raw-colors")).toBe(false);
  });

  it("supports block disable and enable", () => {
    const text = [
      "// twlint-disable no-raw-colors",
      '<div className="bg-[#fff]" />',
      '<div className="bg-[#000]" />',
      "// twlint-enable no-raw-colors",
      '<div className="bg-[#111]" />',
    ].join("\n");
    const matches = createSuppressionMatcher(text);

    expect(matches(2, "no-raw-colors")).toBe(true);
    expect(matches(3, "no-raw-colors")).toBe(true);
    expect(matches(5, "no-raw-colors")).toBe(false);
  });

  it("closes every open disable on a bare enable", () => {
    const text = [
      "// twlint-disable no-raw-colors",
      "// twlint-disable no-magic-spacing",
      "// twlint-enable",
      '<div className="bg-[#fff] p-[13px]" />',
    ].join("\n");
    const matches = createSuppressionMatcher(text);

    expect(matches(4, "no-raw-colors")).toBe(false);
    expect(matches(4, "no-magic-spacing")).toBe(false);
  });

  it("supports HTML comments and ignores trailing descriptions", () => {
    const text = [
      "<!-- twlint-disable-next-line no-raw-colors -- design tokens land next week -->",
      '<div class="bg-[#fff]" />',
    ].join("\n");
    const matches = createSuppressionMatcher(text);

    expect(matches(2, "no-raw-colors")).toBe(true);
  });

  it("does not treat prose outside comments as a directive", () => {
    const text = "const note = 'twlint-disable-next-line no-raw-colors';";
    const matches = createSuppressionMatcher(text);

    expect(matches(1, "no-raw-colors")).toBe(false);
  });

  it("filters a diagnostic list", () => {
    const text = ["// twlint-disable-next-line no-raw-colors", "<div />"].join("\n");
    const filtered = filterSuppressed(
      [diagnostic(1), diagnostic(2), diagnostic(2, "no-magic-spacing")],
      text,
    );

    expect(filtered).toHaveLength(2);
    expect(filtered[0].line).toBe(1);
    expect(filtered[1].rule).toBe("no-magic-spacing");
  });
});
