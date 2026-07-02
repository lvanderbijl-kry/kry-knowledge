import { describe, it, expect } from "vitest";
import { deriveTitle, deriveSummary } from "../import/frontmatter.js";

describe("deriveTitle", () => {
  it("takes the first ATX heading, stripping inline markdown", () => {
    expect(deriveTitle("# Data Model: the `users_patients` Link\n\nbody", "x")).toBe(
      "Data Model: the users_patients Link",
    );
  });

  it("falls back to a title-cased filename when there is no heading", () => {
    expect(deriveTitle("just prose, no heading\n", "first-user-assumptions")).toBe(
      "First User Assumptions",
    );
  });

  it("skips a leading non-heading line and uses the heading below it", () => {
    expect(deriveTitle("<!-- comment -->\n## Second-level Title\n", "x")).toBe("Second-level Title");
  });
});

describe("deriveSummary", () => {
  it("takes the first paragraph after the title", () => {
    const md = "# Title\n\nThe first real paragraph of prose.\n\nA later one.";
    expect(deriveSummary(md, "Title")).toBe("The first real paragraph of prose.");
  });

  it("unwraps a leading blockquote scope note", () => {
    const md = "# Title\n\n> Ground truth from the schema snapshot.\n";
    expect(deriveSummary(md, "Title")).toBe("Ground truth from the schema snapshot.");
  });

  it("skips headings and horizontal rules", () => {
    const md = "# Title\n\n---\n\n## Section\n\nActual summary text.";
    expect(deriveSummary(md, "Title")).toBe("Actual summary text.");
  });

  it("truncates a long paragraph at a word boundary with an ellipsis", () => {
    const long = "word ".repeat(120).trim();
    const summary = deriveSummary(`# T\n\n${long}`, "T");
    expect(summary.length).toBeLessThanOrEqual(281);
    expect(summary.endsWith("…")).toBe(true);
    expect(summary).not.toMatch(/\bwor…$/); // cut at a boundary, not mid-word
  });

  it("falls back to the given fallback when there is no prose", () => {
    expect(deriveSummary("# Only A Title\n", "Only A Title")).toBe("Only A Title");
  });
});
