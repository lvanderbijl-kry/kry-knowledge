import { describe, it, expect } from "vitest";
import { Vocabulary, VocabularyError } from "../corpus/Vocabulary.js";

describe("Vocabulary.loadSeed", () => {
  const vocab = Vocabulary.loadSeed();

  it("loads the seed concepts and capabilities", () => {
    expect(vocab.conceptSlugs()).toContain("patient-user-link");
    expect(vocab.conceptSlugs()).toContain("self-patient");
    expect(vocab.capabilitySlugs()).toContain("access-control");
    expect(vocab.capabilitySlugs()).toContain("sms");
  });

  it("reports membership", () => {
    expect(vocab.hasConcept("patient-user-link")).toBe(true);
    expect(vocab.hasConcept("access-control")).toBe(false); // that's a capability
    expect(vocab.hasCapability("access-control")).toBe(true);
    expect(vocab.hasCapability("patient-user-link")).toBe(false);
  });
});

describe("alias resolution", () => {
  const vocab = Vocabulary.loadSeed();

  it("maps a concept alias to its canonical slug", () => {
    expect(vocab.resolveConcept("child m:n")).toBe("patient-user-link");
    expect(vocab.resolveConcept("users_patients")).toBe("patient-user-link");
  });

  it("is case-insensitive and whitespace-normalizing", () => {
    expect(vocab.resolveConcept("  Child   M:N  ")).toBe("patient-user-link");
  });

  it("resolves a canonical slug to itself", () => {
    expect(vocab.resolveConcept("patient-user-link")).toBe("patient-user-link");
  });

  it("resolves a label to its slug", () => {
    expect(vocab.resolveConcept("Patient ↔ User link")).toBe("patient-user-link");
  });

  it("maps a capability alias to its canonical slug", () => {
    expect(vocab.resolveCapability("authz")).toBe("access-control");
    expect(vocab.resolveCapability("text messaging")).toBe("sms");
  });

  it("returns undefined for an unknown term", () => {
    expect(vocab.resolveConcept("does not exist")).toBeUndefined();
    expect(vocab.resolveCapability("does not exist")).toBeUndefined();
  });

  it("resolve() searches across namespaces", () => {
    expect(vocab.resolve("child m:n")).toEqual({
      namespace: "concept",
      slug: "patient-user-link",
    });
    expect(vocab.resolve("authz")).toEqual({
      namespace: "capability",
      slug: "access-control",
    });
    expect(vocab.resolve("nonsense")).toBeUndefined();
  });
});

describe("tag validation", () => {
  const vocab = Vocabulary.loadSeed();

  it("accepts valid canonical slugs", () => {
    expect(() =>
      vocab.assertValidConcepts(["patient-user-link", "self-patient"]),
    ).not.toThrow();
    expect(() => vocab.assertValidCapabilities(["access-control"])).not.toThrow();
  });

  it("rejects unknown concept slugs with a clear message", () => {
    expect(() => vocab.assertValidConcepts(["nope"])).toThrow(VocabularyError);
    expect(() => vocab.assertValidConcepts(["nope"])).toThrow(
      /unknown concept slug\(s\): nope/,
    );
  });

  it("suggests the canonical slug when an alias was used as a tag", () => {
    // Aliases are not valid tags — only canonical slugs are — but the error helps.
    expect(() => vocab.assertValidConcepts(["child m:n"])).toThrow(
      /did you mean "patient-user-link"/,
    );
  });

  it("rejects unknown capability slugs", () => {
    expect(() => vocab.assertValidCapabilities(["teleportation"])).toThrow(
      /unknown capability slug\(s\): teleportation/,
    );
  });
});

describe("Vocabulary.fromGlossary", () => {
  it("rejects an alias that collides across two slugs", () => {
    expect(() =>
      Vocabulary.fromGlossary({
        concepts: [
          { slug: "a", aliases: ["shared"] },
          { slug: "b", aliases: ["shared"] },
        ],
      }),
    ).toThrow(/resolves to both/);
  });

  it("rejects a duplicate slug", () => {
    expect(() =>
      Vocabulary.fromGlossary({
        capabilities: [{ slug: "dup" }, { slug: "dup" }],
      }),
    ).toThrow(/duplicate capability slug/);
  });

  it("rejects a structurally invalid glossary", () => {
    expect(() =>
      Vocabulary.fromGlossary({ concepts: [{ label: "no slug" }] }),
    ).toThrow(VocabularyError);
  });
});
