// Controlled vocabulary — the glossary of canonical concept/capability slugs and
// the aliases that resolve messy surface phrasing back to them.
//
// Records tag themselves with canonical slugs only (validated at write time);
// aliases exist so retrieval and import can map "child m:n" → `patient-user-link`
// without the caller knowing the canonical spelling.

import fs from "node:fs";
import YAML from "yaml";
import { z } from "zod";

/** Canonical slug shape: lowercase alphanumerics joined by single hyphens (kebab-case). */
const SLUG_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

/** One glossary term: its canonical slug plus optional label/description and aliases. */
const vocabEntrySchema = z
  .object({
    slug: z
      .string()
      .min(1)
      .regex(SLUG_PATTERN, "slug must be kebab-case (lowercase letters, digits and single hyphens)"),
    label: z.string().optional(),
    description: z.string().optional(),
    aliases: z.array(z.string().min(1)).default([]),
  })
  .strict();

const glossarySchema = z
  .object({
    concepts: z.array(vocabEntrySchema).default([]),
    capabilities: z.array(vocabEntrySchema).default([]),
  })
  .strict();

export type VocabEntry = z.infer<typeof vocabEntrySchema>;
export type Glossary = z.infer<typeof glossarySchema>;

/** The two tag namespaces a glossary spans. */
export type Namespace = "concept" | "capability";

/** A resolved surface term: which namespace it belongs to and its canonical slug. */
export interface Resolution {
  readonly namespace: Namespace;
  readonly slug: string;
}

/** Raised on glossary load errors and on tag-validation failures. */
export class VocabularyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "VocabularyError";
  }
}

/** Path to the bundled seed glossary, resolved relative to this module. */
export const SEED_GLOSSARY_URL = new URL("./glossary.seed.yaml", import.meta.url);

/** Normalize a surface term for alias lookup: trim, lowercase, collapse whitespace. */
function normalize(term: string): string {
  return term.trim().toLowerCase().replace(/\s+/g, " ");
}

interface Ns {
  /** Canonical slugs in this namespace. */
  readonly slugs: Set<string>;
  /** normalized surface term → canonical slug. */
  readonly byAlias: Map<string, string>;
}

function buildNamespace(entries: readonly VocabEntry[], namespace: Namespace): Ns {
  const slugs = new Set<string>();
  const byAlias = new Map<string, string>();

  const register = (term: string, slug: string) => {
    const key = normalize(term);
    const existing = byAlias.get(key);
    if (existing && existing !== slug) {
      throw new VocabularyError(
        `${namespace} alias "${term}" resolves to both "${existing}" and "${slug}"`,
      );
    }
    byAlias.set(key, slug);
  };

  for (const entry of entries) {
    if (slugs.has(entry.slug)) {
      throw new VocabularyError(`duplicate ${namespace} slug "${entry.slug}"`);
    }
    slugs.add(entry.slug);
    // The slug and its label resolve to themselves, alongside declared aliases.
    register(entry.slug, entry.slug);
    if (entry.label) register(entry.label, entry.slug);
    for (const alias of entry.aliases) register(alias, entry.slug);
  }

  return { slugs, byAlias };
}

/**
 * A loaded controlled vocabulary. Construct from an in-memory glossary
 * ({@link Vocabulary.fromGlossary}), a file ({@link Vocabulary.fromFile}), or the
 * bundled seed ({@link Vocabulary.loadSeed}).
 */
export class Vocabulary {
  private readonly concepts: Ns;
  private readonly capabilities: Ns;

  private constructor(glossary: Glossary) {
    this.concepts = buildNamespace(glossary.concepts, "concept");
    this.capabilities = buildNamespace(glossary.capabilities, "capability");
  }

  /** Validate and load a glossary from a plain object. */
  static fromGlossary(raw: unknown): Vocabulary {
    const result = glossarySchema.safeParse(raw);
    if (!result.success) {
      const details = result.error.issues
        .map((i) => `${i.path.join(".")}: ${i.message}`)
        .join("; ");
      throw new VocabularyError(`invalid glossary — ${details}`);
    }
    return new Vocabulary(result.data);
  }

  /** Load a glossary from a `.yaml`/`.yml` or `.json` file. */
  static fromFile(path: string | URL): Vocabulary {
    const text = fs.readFileSync(path, "utf8");
    const pathname = path instanceof URL ? path.pathname : path;
    const raw = pathname.endsWith(".json") ? JSON.parse(text) : YAML.parse(text);
    return Vocabulary.fromGlossary(raw);
  }

  /** Load the bundled seed glossary shipped alongside this module. */
  static loadSeed(): Vocabulary {
    return Vocabulary.fromFile(SEED_GLOSSARY_URL);
  }

  /** All canonical concept slugs. */
  conceptSlugs(): string[] {
    return [...this.concepts.slugs];
  }

  /** All canonical capability slugs. */
  capabilitySlugs(): string[] {
    return [...this.capabilities.slugs];
  }

  /** Whether `slug` is a canonical concept. */
  hasConcept(slug: string): boolean {
    return this.concepts.slugs.has(slug);
  }

  /** Whether `slug` is a canonical capability. */
  hasCapability(slug: string): boolean {
    return this.capabilities.slugs.has(slug);
  }

  /** Resolve a surface term (slug, label or alias) to a canonical concept slug. */
  resolveConcept(term: string): string | undefined {
    return this.concepts.byAlias.get(normalize(term));
  }

  /** Resolve a surface term (slug, label or alias) to a canonical capability slug. */
  resolveCapability(term: string): string | undefined {
    return this.capabilities.byAlias.get(normalize(term));
  }

  /** Resolve a surface term across both namespaces (concepts take precedence). */
  resolve(term: string): Resolution | undefined {
    const concept = this.resolveConcept(term);
    if (concept) return { namespace: "concept", slug: concept };
    const capability = this.resolveCapability(term);
    if (capability) return { namespace: "capability", slug: capability };
    return undefined;
  }

  /** Throw {@link VocabularyError} if any slug is not a canonical concept. */
  assertValidConcepts(slugs: readonly string[]): void {
    this.assertValid(slugs, this.concepts, "concept");
  }

  /** Throw {@link VocabularyError} if any slug is not a canonical capability. */
  assertValidCapabilities(slugs: readonly string[]): void {
    this.assertValid(slugs, this.capabilities, "capability");
  }

  private assertValid(slugs: readonly string[], ns: Ns, label: Namespace): void {
    const unknown = slugs.filter((slug) => !ns.slugs.has(slug));
    if (unknown.length > 0) {
      const suggestions = unknown
        .map((slug) => {
          const resolved = ns.byAlias.get(normalize(slug));
          return resolved ? `${slug} (did you mean "${resolved}"?)` : slug;
        })
        .join(", ");
      throw new VocabularyError(`unknown ${label} slug(s): ${suggestions}`);
    }
  }
}
