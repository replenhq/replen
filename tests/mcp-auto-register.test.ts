import { describe, it, expect } from "vitest";
import { deriveSlug } from "../mcp/src/auto-register.js";

const SLUG_RE = /^[a-z0-9][a-z0-9_-]{0,79}$/i;

describe("deriveSlug", () => {
  const cases: Array<[string, string]> = [
    ["nsokin/replen", "replen"],
    ["owner/My-Repo", "my-repo"],
    ["owner/repo.js", "repo-js"],
    ["owner/  weird  ", "weird"],
    ["owner/123-start", "123-start"],
    ["owner/-leading-dash", "leading-dash"],
    ["owner/UPPER_case-1", "upper_case-1"],
  ];

  it.each(cases)("%s → %s (and is SLUG_RE-valid)", (gfn, expected) => {
    const slug = deriveSlug(gfn);
    expect(slug).toBe(expected);
    expect(SLUG_RE.test(slug)).toBe(true);
  });

  it("never emits an empty/invalid slug even for pathological names", () => {
    const pathological = [
      "owner/...",
      "owner/---",
      "owner/😀",
      "owner/  ",
      "owner/",
    ];
    for (const gfn of pathological) {
      const slug = deriveSlug(gfn);
      expect(slug.length).toBeGreaterThan(0);
      expect(SLUG_RE.test(slug)).toBe(true);
    }
  });

  it("caps the slug at 80 chars (SLUG_RE upper bound)", () => {
    const long = "owner/" + "a".repeat(200);
    const slug = deriveSlug(long);
    expect(slug.length).toBeLessThanOrEqual(80);
    expect(SLUG_RE.test(slug)).toBe(true);
  });
});
