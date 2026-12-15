// How this server stays gentle with Shopmonkey and fails fast when Shopmonkey is down. Shopmonkey's terms forbid
// getting around its rate limits, and it publishes no numbers, so the server reads them from each answer.
//
// - Pacing: when an answer says few requests are left in the current minute, the next ones are spread out.
// - Circuit: after several failures in a row (no answer, or 5xx), requests stop for a short pause and are refused
//   with "the request was not run", so a Shopmonkey outage is not hammered; one request then tests the water.

const CIRCUIT_FAILURES = 5;
const CIRCUIT_WINDOW_MS = 60_000;
const CIRCUIT_OPEN_MS = 30_000;
const PACE_FRESH_MS = 60_000;

// ── pacing ───────────────────────────────────────────────────────────────────

interface Pace { limit: number | null; remaining: number | null; at: number }
let pace: Pace | null = null;

const num = (v: string | null): number | null => {
  if (v === null) return null;
  const n = Number(v.split(',')[0].trim());
  return Number.isFinite(n) && n >= 0 ? n : null;
};

/** Reads the rate-limit headers of one answer: the per-minute ones when Shopmonkey sends several windows. */
export function notePace(headers: Headers, now = Date.now()): void {
  const pick = (kind: 'limit' | 'remaining'): number | null =>
    num(headers.get(`x-ratelimit-${kind}-minute`)) ?? num(headers.get(`x-ratelimit-${kind}`)) ?? num(headers.get(`ratelimit-${kind}`));
  const limit = pick('limit');
  const remaining = pick('remaining');
  if (limit === null && remaining === null) return;
  pace = { limit, remaining, at: now };
}

/** How long the next request should wait so the rest of the minute's budget is spread out (0 when there is room). */
export function paceDelay(now = Date.now()): number {
  if (!pace || pace.remaining === null || now - pace.at > PACE_FRESH_MS) return 0;
  const limit = pace.limit ?? 60;
  const low = Math.max(2, Math.ceil(limit * 0.1));
  if (pace.remaining > low) return 0;
  return Math.ceil(60_000 / Math.max(limit, 1));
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

/** Full jitter: a random wait up to the exponential step, so retries from several callers do not line up. */
export function backoff(attempt: number, random = Math.random): number {
  return Math.round(random() * 1000 * Math.pow(2, attempt));
}

export function resetResilience(): void {
  pace = null;
  failures = [];
  openUntil = 0;
  probing = false;
  probingSince = 0;
}
