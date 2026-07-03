// Usage telemetry — log every read (query → hit) so we can measure read/hit
// traffic, coverage, and ultimately the token savings the knowledge service
// buys the fleet (docs/PLAN.md §5 "log query→hit for measuring token savings").
//
// A "hit" is a read that returned at least one record/page; a "miss" is a read
// that returned nothing. The hit rate over time is the coverage signal — a high
// miss rate means the corpus doesn't yet answer what the fleet is asking. The
// ids returned let us see *which* records/pages are doing the answering.
//
// Design notes:
//   • **In-memory, bounded.** DynamoDB is only *optionally* retained for this
//     ephemeral operational data (docs/PLAN.md §3); the initial build keeps a
//     bounded ring buffer in the resident process and exposes an aggregate. A
//     durable {@link UsageSink} can be plugged in later without touching callers.
//   • **Never throws.** Telemetry is a side effect of serving a read; a bug here
//     must never fail the read itself. `record()` swallows sink errors.
//   • **No PII beyond the OIDC email/agent subject we already hold for audit**
//     (docs/PLAN.md §6 per-read attribution). We store the query text — it is a
//     code question, not user data — and the record ids, never record bodies.

/** Which transport served the read. */
export type UsageSurface = "web" | "rest" | "mcp";

/** The read action performed — mirrors the read API's five verbs. */
export type UsageAction =
  | "search"
  | "get"
  | "by-repo"
  | "by-concept"
  | "by-capability";

/** One recorded read. */
export interface UsageEvent {
  /** ISO-8601 instant the read was served. */
  readonly at: string;
  /** Transport that served it. */
  readonly surface: UsageSurface;
  /** The read verb. */
  readonly action: UsageAction;
  /** OIDC email (web) or token subject (machine) the read is attributed to. */
  readonly actor: string;
  /** Free-text query for a search; the id/path/key/slug for the other verbs. */
  readonly query: string;
  /** Whether the read returned at least one record/page. */
  readonly hit: boolean;
  /** How many records/pages answered (pointers for a search, 1 for a get, …). */
  readonly hits: number;
  /** Ids of the records that answered (empty for a page-only or missed read). */
  readonly recordIds: readonly string[];
}

/** The fields a caller supplies; `at` is stamped by {@link UsageTelemetry.record}. */
export type UsageEventInput = Omit<UsageEvent, "at">;

/**
 * A durable destination for usage events (e.g. DynamoDB). The in-memory
 * telemetry keeps its ring buffer regardless; a sink, when configured, also
 * receives every event so the data survives a container recycle.
 */
export interface UsageSink {
  write(event: UsageEvent): void;
}

/** Aggregate read/hit stats over the retained window — the coverage signal. */
export interface UsageStats {
  /** Events currently retained (may be < total reads once the buffer wraps). */
  readonly events: number;
  /** Reads that returned ≥1 record/page. */
  readonly hits: number;
  /** Reads that returned nothing. */
  readonly misses: number;
  /** `hits / events`, or 0 when there are no events. */
  readonly hitRate: number;
  /** Distinct record ids that have answered ≥1 read — corpus coverage. */
  readonly recordsAnswered: number;
  /** Event count per action. */
  readonly byAction: Readonly<Record<UsageAction, number>>;
}

/** Default cap on retained events before the oldest are dropped. */
export const DEFAULT_MAX_EVENTS = 5000;

/** Zeroed per-action tally. */
function emptyByAction(): Record<UsageAction, number> {
  return { search: 0, get: 0, "by-repo": 0, "by-concept": 0, "by-capability": 0 };
}

/**
 * Resident usage telemetry: a bounded, in-memory log of reads with an aggregate
 * view. Optionally mirrors every event to a durable {@link UsageSink}.
 */
export class UsageTelemetry {
  private readonly buffer: UsageEvent[] = [];
  private readonly maxEvents: number;
  private readonly sink?: UsageSink;
  /** Reference clock; injectable so tests get deterministic timestamps. */
  private readonly now: () => Date;

  constructor(
    options: { maxEvents?: number; sink?: UsageSink; now?: () => Date } = {},
  ) {
    this.maxEvents = Math.max(1, Math.trunc(options.maxEvents ?? DEFAULT_MAX_EVENTS));
    this.sink = options.sink;
    this.now = options.now ?? (() => new Date());
  }

  /**
   * Record a read. Stamps `at`, appends to the bounded buffer (dropping the
   * oldest once full), and forwards to the sink. Never throws — a telemetry
   * failure must not fail the read that triggered it.
   */
  record(input: UsageEventInput): void {
    try {
      const event: UsageEvent = { at: this.now().toISOString(), ...input };
      this.buffer.push(event);
      if (this.buffer.length > this.maxEvents) this.buffer.shift();
      this.sink?.write(event);
    } catch {
      // Swallow: telemetry is best-effort and must never break serving a read.
    }
  }

  /** A copy of the retained events, oldest first. */
  events(): UsageEvent[] {
    return [...this.buffer];
  }

  /** Aggregate the retained events into the coverage/hit-rate view. */
  stats(): UsageStats {
    const byAction = emptyByAction();
    const answered = new Set<string>();
    let hits = 0;
    for (const event of this.buffer) {
      byAction[event.action] += 1;
      if (event.hit) hits += 1;
      for (const id of event.recordIds) answered.add(id);
    }
    const events = this.buffer.length;
    return {
      events,
      hits,
      misses: events - hits,
      hitRate: events === 0 ? 0 : hits / events,
      recordsAnswered: answered.size,
      byAction,
    };
  }
}
