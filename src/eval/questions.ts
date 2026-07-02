// Retrieval eval questions — the fixed, representative question set the corpus
// go/no-go is measured against (see docs/PLAN.md §9 Phase 1).
//
// Four classes exercise distinct retrieval demands:
//   • broad        — repo/capability-level "what does X do / where do we do Y"
//   • narrow       — a specific entity or mechanism
//   • reverse-lookup — structured filter by concept/capability/repo (the by-* indexes)
//   • cross-domain — a query whose right answers span *both* seed corpora
//
// `expect` lists the source paths (`<corpus>/<relpath>`) that MUST appear in the
// top-K pointers for the question to pass — matched by record→source, not by title,
// so exact heading punctuation never affects the verdict.

import type { SearchFilters } from "../search/query.js";

export type QuestionClass = "broad" | "narrow" | "reverse-lookup" | "cross-domain";

export interface Question {
  readonly id: string;
  readonly cls: QuestionClass;
  /** Free-text query (may be empty for a pure structured reverse-lookup). */
  readonly query: string;
  /** Structured filters, mirroring an agent's `knowledge_search` call. */
  readonly filters?: SearchFilters;
  /** Source paths that must resolve within the top-K for a pass. */
  readonly expect: readonly string[];
  /** Optional per-question top-K override (defaults to {@link DEFAULT_K}). */
  readonly k?: number;
  /**
   * When true, the top-K must also draw from **more than one** source corpus for
   * the question to pass — the defining property of a cross-domain query. Lets a
   * cross-domain question assert one strong anchor doc *and* that the same query
   * reaches the other corpus, without pinning a second tie-scored doc by rank.
   */
  readonly spanCorpora?: boolean;
  /** One-line description of what the question probes. */
  readonly note: string;
}

/** Default number of pointers a question is judged over. */
export const DEFAULT_K = 8;

export const QUESTIONS: readonly Question[] = [
  // ── broad ────────────────────────────────────────────────────────────────
  {
    id: "b1",
    cls: "broad",
    query: "kry user service verticle routes",
    expect: ["kry-test-data-generator/knowledge/services/kry-user.md"],
    note: "What does kry-user do?",
  },
  {
    id: "b2",
    cls: "broad",
    query: "messaging recipient sms",
    expect: ["children-research/research/messaging-recipients.md"],
    note: "Where do we message / SMS users?",
  },
  {
    id: "b3",
    cls: "broad",
    query: "services inventory",
    expect: ["kry-test-data-generator/knowledge/system/services-inventory.md"],
    note: "What services exist?",
  },

  // ── narrow ───────────────────────────────────────────────────────────────
  {
    id: "n1",
    cls: "narrow",
    query: "users_patients join table schema composite primary key cardinality",
    expect: ["children-research/data-model.md"],
    note: "How is the users_patients link modelled in the database?",
  },
  {
    id: "n2",
    cls: "narrow",
    query: "how is a user's access to a patient's medical records authorised",
    expect: ["children-research/research/access-control.md"],
    note: "How is patient-data access authorised via the link?",
  },
  {
    id: "n3",
    cls: "narrow",
    query: "care_recipient France multi-tenancy identity model carte vitale",
    expect: ["children-research/research/care-recipient-fr.md"],
    note: "What is the France care_recipient model?",
  },

  // ── reverse-lookup (structured filters — the by-* indexes) ─────────────────
  {
    id: "r1",
    cls: "reverse-lookup",
    query: "",
    filters: { concepts: ["care-recipient"] },
    expect: ["children-research/research/care-recipient-fr.md"],
    note: "by-concept: care-recipient",
  },
  {
    id: "r2",
    cls: "reverse-lookup",
    query: "",
    filters: { repos: ["kry-meeting"] },
    expect: [
      "kry-test-data-generator/knowledge/services/kry-meeting.md",
      "kry-test-data-generator/knowledge/databases/kry-meeting-shift-tables.md",
    ],
    note: "by-repo: kry-meeting",
    k: 12,
  },
  {
    id: "r3",
    cls: "reverse-lookup",
    query: "",
    filters: { capabilities: ["access-control"] },
    expect: [
      "children-research/research/access-control.md",
      "children-research/security-concerns.md",
      "kry-test-data-generator/knowledge/patterns/auth.md",
    ],
    note: "by-capability: access-control",
    k: 12,
  },

  // ── cross-domain (a single query must reach *both* seed corpora) ───────────
  {
    id: "x1",
    cls: "cross-domain",
    query: "authentication session cookie",
    expect: ["kry-test-data-generator/knowledge/patterns/auth.md"],
    spanCorpora: true,
    note: "Auth/sessions — the KB pattern plus a migration doc touching the same callers.",
  },
  {
    id: "x2",
    cls: "cross-domain",
    query: "meeting patient",
    expect: ["children-research/research/meetings-medical-data.md"],
    spanCorpora: true,
    note: "kry-meeting — the meetings/medical-data slice plus the per-service docs.",
  },
  {
    id: "x3",
    cls: "cross-domain",
    query: "capitation payment",
    expect: ["children-research/research/payments-invoicing.md"],
    spanCorpora: true,
    k: 10,
    note: "Payments — the migration impact plus the capitation service doc.",
  },
];
