// How this server stays gentle with Shopmonkey and fails fast when Shopmonkey is down. Shopmonkey's terms forbid
// getting around its rate limits, and it publishes no numbers, so the server reads them from each answer.
//
// - Pacing: when an answer says few requests are left in the current minute, the next ones go out one at a time at
//   the limit's pace; a request that would wait longer than its caller can is refused, not sent late.
// - Circuit: after 5 failures in a row (no answer, or a 5xx) within a minute, requests stop for 30 seconds and are
//   refused with "the request was not run", so an outage is not hammered; one request then tests Shopmonkey. Any
//   route counts: one route failing five times in a row pauses all of them, which is the safe side for writes.

const CIRCUIT_FAILURES = 5;
const CIRCUIT_WINDOW_MS = 60_000;
const CIRCUIT_OPEN_MS = 30_000;
const PACE_FRESH_MS = 60_000;

// ── pacing ───────────────────────────────────────────────────────────────────

interface Pace { limit: number | null; remaining: number | null; at: number }
let pace: Pace | null = null;
// The time the next paced request may go out: callers reserve turns one after another instead of waking together.
let nextAt = 0;

const num = (v: string | null): number | null => {
  if (v === null) return null;
  const n = Number(v.split(',')[0].trim());
  return Number.isFinite(n) && n >= 0 ? n : null;
};

/** Reads the rate-limit headers of one answer, from one family: the per-minute one when Shopmonkey sends several. */
export function notePace(headers: Headers, now = Date.now()): void {
  for (const [limitName, remainingName] of [
    ['x-ratelimit-limit-minute', 'x-ratelimit-remaining-minute'],
    ['x-ratelimit-limit', 'x-ratelimit-remaining'],
    ['ratelimit-limit', 'ratelimit-remaining'],
  ]) {
    const limit = num(headers.get(limitName));
    const remaining = num(headers.get(remainingName));
    if (limit === null && remaining === null) continue;
    pace = { limit, remaining, at: now };
    return;
  }
}

/** The spacing the minute's budget calls for: 0 when there is room, else one request per 60 s / limit. */
export function paceInterval(now = Date.now()): number {
  if (!pace || pace.remaining === null || now - pace.at > PACE_FRESH_MS) return 0;
  const limit = pace.limit ?? 60;
  const low = Math.max(2, Math.ceil(limit * 0.1));
  if (pace.remaining > low) return 0;
  return Math.ceil(60_000 / Math.max(limit, 1));
}

/**
 * Reserves this request's turn and says how long to wait for it; null when the wait would pass maxWait (the request is
 * then refused without a turn, so it does not delay the others).
 */
export function paceReserve(maxWait: number, now = Date.now()): number | null {
  const interval = paceInterval(now);
  if (interval === 0) return 0;
  const at = Math.max(now, nextAt);
  if (at - now > maxWait) return null;
  nextAt = at + interval;
  return at - now;
}

// ── circuit ──────────────────────────────────────────────────────────────────

let failures: number[] = [];
let openUntil = 0;
let probing = false;
let probingSince = 0;

/** Throws nothing; answers whether a request may go out now, and why not. */
export function circuitCheck(now = Date.now()): { allowed: true } | { allowed: false; retryInSeconds: number; failures: number } {
  if (openUntil > now) return { allowed: false, retryInSeconds: Math.ceil((openUntil - now) / 1000), failures: failures.length };
  if (openUntil !== 0) {
    // Half open: one request tests Shopmonkey; the others wait for its answer (at most 30 s, if the probe never ends).
    if (probing && now - probingSince < CIRCUIT_OPEN_MS) return { allowed: false, retryInSeconds: 5, failures: failures.length };
    probing = true;
    probingSince = now;
  }
  return { allowed: true };
}

/** The probe gave no verdict (a 429, a local error): the next request may probe again. */
export function releaseProbe(): void {
  probing = false;
}

/** A failure that says Shopmonkey itself is in trouble: no answer, or a 5xx. Returns true when it opened the circuit. */
export function noteUpstreamTrouble(now = Date.now()): boolean {
  failures = failures.filter(t => now - t < CIRCUIT_WINDOW_MS);
  failures.push(now);
  const wasProbe = probing;
  probing = false;
  if (wasProbe || failures.length >= CIRCUIT_FAILURES) {
    const opened = openUntil <= now;
    openUntil = now + CIRCUIT_OPEN_MS;
    return opened;
  }
  return false;
}

/** Any answer from Shopmonkey that is not trouble (2xx, 4xx) closes the circuit. */
export function noteUpstreamFine(): void {
  failures = [];
  openUntil = 0;
  probing = false;
}

// ── status and tests ─────────────────────────────────────────────────────────

export function resilienceStatus(now = Date.now()): {
  pace: { limit: number | null; remaining: number | null; seenAt: string } | null;
  circuit: { open: boolean; until: string | null; recentFailures: number };
} {
  return {
    pace: pace ? { limit: pace.limit, remaining: pace.remaining, seenAt: new Date(pace.at).toISOString() } : null,
    circuit: { open: openUntil > now, until: openUntil > now ? new Date(openUntil).toISOString() : null, recentFailures: failures.filter(t => now - t < CIRCUIT_WINDOW_MS).length },
  };
}

/** Equal jitter: half the exponential step plus a random half, so retries never fire at once nor line up. */
export function backoff(attempt: number, random = Math.random): number {
  const step = 1000 * Math.pow(2, attempt);
  return Math.round(step / 2 + random() * step / 2);
}

export function resetResilience(): void {
  pace = null;
  nextAt = 0;
  failures = [];
  openUntil = 0;
  probing = false;
  probingSince = 0;
}
