// Per-tool health since the process started, for server_status: how many calls each tool answered, how many ended in
// an error, and how long they took (p50 / p95 / max over the last 200 calls of that tool). Reads are measured too: the
// write journal covers writes only. Kept in memory, no arguments or results, so a restart starts from zero.

interface ToolStat { calls: number; errors: number; durations: number[]; lastErrorAt: string | null }

const WINDOW = 200;
const MAX_TOOLS = 400;
const stats = new Map<string, ToolStat>();
let filterRefusals = 0;

export function recordToolCall(name: string, ms: number, isError: boolean, at = new Date()): void {
  let s = stats.get(name);
  if (!s) {
    if (stats.size >= MAX_TOOLS) return;
    s = { calls: 0, errors: 0, durations: [], lastErrorAt: null };
    stats.set(name, s);
  }
  s.calls++;
  if (isError) { s.errors++; s.lastErrorAt = at.toISOString(); }
  s.durations.push(Math.max(0, Math.round(ms)));
  if (s.durations.length > WINDOW) s.durations.shift();
}

/** A where filter refused before sending, or an answer withheld because Shopmonkey ignored the filter. */
export function noteFilterRefusal(): void { filterRefusals++; }

const pct = (sorted: number[], p: number) => sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))] : null;

export interface ToolStatsSummary {
  since: string;
  calls: number;
  errors: number;
  filterRefusals: number;
  /** The busiest tools first (up to 25): calls, errors, p50/p95/max milliseconds. */
  tools: Array<{ tool: string; calls: number; errors: number; p50ms: number | null; p95ms: number | null; maxMs: number | null; lastErrorAt: string | null }>;
}

const startedAt = new Date().toISOString();

export function toolStats(): ToolStatsSummary {
  let calls = 0, errors = 0;
  const tools = [...stats.entries()].map(([tool, s]) => {
    calls += s.calls; errors += s.errors;
    const sorted = [...s.durations].sort((a, b) => a - b);
    return { tool, calls: s.calls, errors: s.errors, p50ms: pct(sorted, 0.5), p95ms: pct(sorted, 0.95), maxMs: sorted.length ? sorted[sorted.length - 1] : null, lastErrorAt: s.lastErrorAt };
  }).sort((a, b) => b.calls - a.calls).slice(0, 25);
  return { since: startedAt, calls, errors, filterRefusals, tools };
}

/** Test hook. */
export function resetToolStats(): void { stats.clear(); filterRefusals = 0; }
