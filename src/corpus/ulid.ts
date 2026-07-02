// ULID generation — the stable, lexicographically-sortable id the service assigns
// to every record on append (see docs/PLAN.md §2 frontmatter `id`).
//
// A ULID is 128 bits rendered as 26 Crockford-base32 chars: a 48-bit millisecond
// timestamp (10 chars) followed by 80 bits of randomness (16 chars). The timestamp
// prefix makes ids sort by creation time, which is why every generated artifact can
// sort records by id and get a stable, chronological order.
//
// The alphabet and 26-char shape match the `ULID` regex enforced in `schema.ts`.

/** Crockford base32 alphabet (excludes I, L, O, U to avoid ambiguity). */
const ENCODING = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
const ENCODING_LEN = ENCODING.length; // 32
const TIME_LEN = 10;
const RANDOM_LEN = 16;

/** Largest timestamp representable in 10 base32 chars (48 bits). */
const MAX_TIME = 281474976710655; // 2^48 - 1

/** A source of randomness in `[0, 1)`; injectable so tests can be deterministic. */
export type Rng = () => number;

function encodeTime(time: number, len: number): string {
  if (!Number.isInteger(time) || time < 0 || time > MAX_TIME) {
    throw new RangeError(`ULID timestamp out of range: ${time}`);
  }
  let out = "";
  let remaining = time;
  for (let i = len - 1; i >= 0; i--) {
    const mod = remaining % ENCODING_LEN;
    out = ENCODING[mod] + out;
    remaining = (remaining - mod) / ENCODING_LEN;
  }
  return out;
}

/**
 * Draw a single in-range encoding index from `rng`. Guards the documented
 * `[0, 1)` contract so a misbehaving injected rng (returning 1, a negative, or a
 * non-finite value) fails loudly here rather than silently producing an
 * `ENCODING[undefined]` and a corrupt ULID string.
 */
function randomIndex(rng: Rng): number {
  const r = rng();
  if (!Number.isFinite(r) || r < 0 || r >= 1) {
    throw new RangeError(`rng() must return a value in [0, 1); got: ${r}`);
  }
  return Math.floor(r * ENCODING_LEN);
}

function encodeRandom(len: number, rng: Rng): string {
  let out = "";
  for (let i = 0; i < len; i++) {
    out += ENCODING[randomIndex(rng)];
  }
  return out;
}

/**
 * Generate a ULID for the given millisecond timestamp (defaults to now) using the
 * given randomness source (defaults to {@link Math.random}). Pass both to make the
 * result deterministic in tests.
 */
export function ulid(time: number = Date.now(), rng: Rng = Math.random): string {
  return encodeTime(time, TIME_LEN) + encodeRandom(RANDOM_LEN, rng);
}

/** A zero-argument id factory, as {@link RecordStore} consumes. */
export type UlidFactory = () => string;

/**
 * A monotonic factory: within a single millisecond it increments the random
 * component instead of drawing fresh randomness, so ids created back-to-back are
 * strictly increasing (and therefore stably sortable) even at sub-millisecond rates.
 */
export function monotonicUlidFactory(
  clock: () => number = Date.now,
  rng: Rng = Math.random,
): UlidFactory {
  let lastTime = -1;
  let lastRandom: number[] = [];

  const drawRandom = (): number[] =>
    Array.from({ length: RANDOM_LEN }, () => randomIndex(rng));

  const increment = (chars: number[]): number[] => {
    const next = [...chars];
    for (let i = next.length - 1; i >= 0; i--) {
      if (next[i] < ENCODING_LEN - 1) {
        next[i] += 1;
        return next;
      }
      next[i] = 0;
    }
    // Overflow within the same millisecond is astronomically unlikely; fall back
    // to fresh randomness rather than emitting a duplicate.
    return drawRandom();
  };

  return () => {
    const time = clock();
    if (time === lastTime) {
      lastRandom = increment(lastRandom);
    } else {
      lastTime = time;
      lastRandom = drawRandom();
    }
    const random = lastRandom.map((n) => ENCODING[n]).join("");
    return encodeTime(time, TIME_LEN) + random;
  };
}
