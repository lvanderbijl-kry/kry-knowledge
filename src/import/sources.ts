// Source manifest — the curated frontmatter the importer retrofits onto the two
// seed corpora (see docs/PLAN.md §9 Phase 1).
//
// The importer derives `title`, `summary` and `body` mechanically from each file
// (see frontmatter.ts). Everything a machine can't infer — the kind, the trust
// level, the controlled-vocabulary `concepts`/`capabilities` tags, retrieval
// `aliases`, and which repo(s) a doc is *about* — is curated here, one entry per
// source file keyed by its path relative to the corpus root.
//
// `concepts`/`capabilities` values must be canonical glossary slugs (glossary.seed.yaml);
// the importer validates them against the vocabulary, so a typo here fails the import.

import os from "node:os";
import path from "node:path";
import type { RecordKind } from "../corpus/schema.js";

/** Curated, per-document frontmatter overrides. Everything is optional. */
export interface DocMeta {
  /**
   * Detail axis. Defaults to `synthesis` (these corpora are synthesis notes).
   * Page altitude (L1/L2/L3) is *not* set here — the curator derives it from a
   * page's `repos` scope, so nothing in this manifest pins it.
   */
  readonly kind?: RecordKind;
  /** Defaults to `canonical` — the seed corpora are the curated reference truth. */
  readonly trust?: "proposed" | "canonical";
  /** Repo(s) the doc is *about*. Replaces the corpus default when given. */
  readonly repos?: readonly string[];
  /** Canonical concept slugs (validated against the glossary). */
  readonly concepts?: readonly string[];
  /** Canonical capability slugs (validated against the glossary). */
  readonly capabilities?: readonly string[];
  /** Retrieval aliases — surface phrasings that should find this doc. */
  readonly aliases?: readonly string[];
  /** Override the heading-derived title. */
  readonly title?: string;
  /** Override the auto-extracted summary. */
  readonly summary?: string;
}

/** A corpus to import: where it lives on disk and the per-file curation for it. */
export interface SourceCorpus {
  /** Human label used in logs and the eval report. */
  readonly name: string;
  /** Absolute path to the corpus root on disk. */
  readonly dir: string;
  /** Repo tag applied to a doc that doesn't name its own `repos`. */
  readonly defaultRepo: string;
  /** Per-file curation, keyed by POSIX path relative to `dir`. */
  readonly docs: Readonly<Record<string, DocMeta>>;
}

const HOME = os.homedir();

// ── children-research (kry-user user↔patient M:N migration deep-dive) ──────────

const CHILDREN_RESEARCH: SourceCorpus = {
  name: "children-research",
  // Defaults assume the standard `~/kry/code` checkout layout; override with the
  // `KB_CHILDREN_RESEARCH_DIR` env var (or `--children-research <dir>`) elsewhere.
  dir: process.env["KB_CHILDREN_RESEARCH_DIR"] ?? path.join(HOME, "kry/code/kry-user/docs/children-research"),
  defaultRepo: "kry-user",
  docs: {
    "README.md": {
      concepts: ["patient-user-link"],
      aliases: ["children research", "m:n migration", "user patient migration overview"],
    },
    "context.md": {
      concepts: ["patient-user-link", "self-patient"],
      aliases: ["terminology", "user account vs patient"],
    },
    "glossary.md": {
      concepts: ["patient-user-link", "care-recipient", "symptom-ids", "self-patient"],
      aliases: ["concept dictionary", "naming inversions", "symptom ids", "symptom identifiers"],
    },
    "data-model.md": {
      concepts: ["patient-user-link"],
      capabilities: ["data-model"],
      aliases: ["users_patients", "join table", "composite primary key", "cardinality"],
    },
    "affected-endpoints.md": {
      concepts: ["patient-user-link"],
      capabilities: ["access-control"],
      aliases: ["endpoints", "affected apis"],
    },
    "changes-required.md": {
      concepts: ["patient-user-link"],
      aliases: ["change list", "migration work"],
    },
    "coverage-audit.md": {
      concepts: ["patient-user-link"],
      aliases: ["coverage", "did we miss repos"],
    },
    "impact-report.md": {
      concepts: ["patient-user-link"],
      aliases: ["impact", "synthesis"],
    },
    "patient_user_relationship_findings_wip.md": {
      trust: "proposed",
      concepts: ["patient-user-link"],
      aliases: ["wip", "findings", "one patient multiple users"],
    },
    "removable.md": {
      concepts: ["patient-user-link"],
      aliases: ["dead code", "unused endpoints"],
    },
    "security-concerns.md": {
      concepts: ["patient-user-link"],
      capabilities: ["access-control"],
      aliases: ["security risks", "idor", "wrongly grant access"],
    },
    "research/access-control.md": {
      concepts: ["patient-user-link"],
      capabilities: ["access-control"],
      aliases: ["authorisation", "acl", "how is access authorised"],
    },
    "research/additional-consumers-and-consent.md": {
      concepts: ["patient-user-link"],
      capabilities: ["messaging"],
      aliases: ["consent", "additional consumers"],
    },
    "research/analytics-longtail.md": {
      repos: ["kry-user", "kry-data-store"],
      concepts: ["patient-user-link"],
      aliases: ["analytics", "dwh", "looker"],
    },
    "research/caller-triage.md": {
      concepts: ["patient-user-link"],
      capabilities: ["service-integration"],
      aliases: ["datadog callers", "triage"],
    },
    "research/care-recipient-fr.md": {
      concepts: ["care-recipient", "patient-user-link"],
      aliases: ["france", "carte vitale", "multi tenancy", "care_recipient"],
    },
    "research/client-apps.md": {
      concepts: ["patient-user-link"],
      aliases: ["client apps", "patient facing clients"],
    },
    "research/coverage-code-search.md": {
      concepts: ["patient-user-link"],
      aliases: ["code search coverage"],
    },
    "research/coverage-datadog-callers.md": {
      concepts: ["patient-user-link"],
      capabilities: ["service-integration"],
      aliases: ["datadog dependency map", "inbound callers"],
    },
    "research/dead-code.md": {
      concepts: ["patient-user-link"],
      aliases: ["dead code verification"],
    },
    "research/event-consumers.md": {
      concepts: ["patient-user-link"],
      capabilities: ["messaging", "service-integration"],
      aliases: ["message bus", "async", "event consumers", "kafka"],
    },
    "research/first-user-assumptions.md": {
      concepts: ["patient-user-link", "self-patient"],
      aliases: ["first user", "single user assumption", "only user"],
    },
    "research/gap-fill-additional-repos.md": {
      repos: ["kry-user", "kry-data-store", "notification-engine", "clinician-scheduling", "digiphysical"],
      concepts: ["patient-user-link"],
      aliases: ["gap fill", "additional repos"],
    },
    "research/kry-user-api-surface.md": {
      concepts: ["patient-user-link"],
      capabilities: ["access-control"],
      aliases: ["api surface", "endpoints", "http api"],
    },
    "research/link-creation-and-gating.md": {
      concepts: ["patient-user-link"],
      capabilities: ["access-control"],
      aliases: ["write side", "link creation", "gating"],
    },
    "research/meetings-medical-data.md": {
      repos: ["kry-meeting", "kry-video-meeting", "kry-case-service", "facts-machine", "kry-user"],
      concepts: ["patient-meeting-matching", "patient-user-link"],
      aliases: ["medical data", "naming confusion", "meeting binding"],
    },
    "research/messaging-recipients.md": {
      concepts: ["patient-user-link"],
      capabilities: ["messaging", "sms"],
      aliases: ["sms recipients", "who to message", "notification recipient"],
    },
    "research/new-repos-deepdive.md": {
      concepts: ["patient-user-link"],
      capabilities: ["service-integration"],
      aliases: ["new repos", "consumers deep dive"],
    },
    "research/open-questions-resolved.md": {
      concepts: ["patient-user-link"],
      aliases: ["open questions", "resolved"],
    },
    "research/org-consumer-sweep.md": {
      concepts: ["patient-user-link"],
      capabilities: ["service-integration"],
      aliases: ["org sweep", "consumer sweep", "code search"],
    },
    "research/payments-invoicing.md": {
      repos: ["kry-user", "kry-payment"],
      concepts: ["patient-user-link"],
      capabilities: ["payments"],
      aliases: ["invoicing", "reimbursement", "who gets charged"],
    },
  },
};

// ── kry-test-data-generator/knowledge (broad per-service knowledge base) ───────

const TEST_DATA_GENERATOR: SourceCorpus = {
  name: "kry-test-data-generator/knowledge",
  // Defaults assume the standard `~/kry/code` checkout layout; override with the
  // `KB_TDG_DIR` env var (or `--tdg <dir>`) elsewhere.
  dir: process.env["KB_TDG_DIR"] ?? path.join(HOME, "kry/code/kry-test-data-generator/knowledge"),
  defaultRepo: "kry-test-data-generator",
  docs: {
    "README.md": {
      capabilities: ["test-data-generation"],
      aliases: ["knowledge base"],
    },
    "system/services-inventory.md": {
      capabilities: ["service-integration"],
      aliases: ["services inventory", "list of services", "what services exist"],
    },
    "services/kry-user.md": {
      repos: ["kry-user"],
      capabilities: ["access-control"],
      aliases: ["user service", "kry-user routes", "user verticle"],
    },
    "services/kry-meeting.md": {
      repos: ["kry-meeting"],
      concepts: ["patient-meeting-matching"],
      capabilities: ["booking"],
      aliases: ["meeting service", "kry-meeting service"],
    },
    "services/kry-capitation.md": {
      repos: ["kry-capitation"],
      capabilities: ["payments"],
      aliases: ["capitation service"],
    },
    "services/kry-view-layer.md": {
      repos: ["kry-view-layer"],
      aliases: ["view layer", "bff", "backend for frontend"],
    },
    "services/facts-machine.md": {
      repos: ["facts-machine"],
      aliases: ["facts machine service"],
    },
    "patterns/auth.md": {
      repos: ["kry-user"],
      capabilities: ["access-control"],
      aliases: ["authentication", "sessions", "cookies", "jwt", "session cookie", "base action"],
    },
    "patterns/no-availability-booking.md": {
      repos: ["kry-meeting"],
      capabilities: ["booking"],
      aliases: ["no availability", "walk-in booking", "slots", "availability"],
    },
    "patterns/service-calls.md": {
      capabilities: ["service-integration"],
      aliases: ["inter-service communication", "hmac", "feign", "service to service"],
    },
    "databases/kry-meeting-shift-tables.md": {
      repos: ["kry-meeting"],
      capabilities: ["data-model"],
      aliases: ["shift tables", "time slots", "schema", "kry-meeting database"],
    },
  },
};

/** The default seed corpora, in a stable order (children-research first). */
export const SOURCE_CORPORA: readonly SourceCorpus[] = [CHILDREN_RESEARCH, TEST_DATA_GENERATOR];
