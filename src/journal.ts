import { AsyncLocalStorage } from 'node:async_hooks';
import { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import { dirname, join } from 'node:path';

// The write journal: one row for every call of a tool that can change Shopmonkey, kept on the server's volume next to
// the OAuth state, so the owner can see what an agent changed, in which record, and whether Shopmonkey confirmed it.
// Shopmonkey's terms (June 2026) make the shop answer for what an agent does in its account.
//
// Kept: time, tool, who (signed-in account and client name), dryRun and confirm, the outcome, verified (when the tool
// reports it), the record IDs among the tool's arguments, and each Shopmonkey write the call made (method, route
// template, path with IDs only, status). Never kept: argument values other than IDs, bodies, results, error text.

export interface Caller { subject: string; client: string | null; clientId?: string | null }
export interface UpstreamWrite {
  method: string;
  route: string;
  /** The path with record IDs only: a parameter that is not an ID (a plate, a VIN, an email) is masked. */
  path: string;
  status: number | null;
  ok: boolean;
  /** Shopmonkey's or this server's error code on a failure (uncertain, timeout, network, rate_limited, API-...). */
  code: string | null;
  /** read for a failed read inside a write call (only failed reads are kept); write otherwise. */
  access: 'read' | 'write';
  /** The tool found the change already in place (e.g. a label already on the record): nothing was written or lost. */
  noop?: boolean;
}
export type Outcome = 'written' | 'no_write' | 'refused' | 'upstream_error' | 'uncertain' | 'partial' | 'exception' | 'approval_requested';
/** How a gated action was allowed: the owner's answer to the server's form, or the confirm flag the model set. */
export type Approval = 'form' | 'declined' | 'confirm_flag';

export interface JournalRow {
  id: string;
  at: string;
  tool: string;
  subject: string | null;
  client: string | null;
  dryRun: boolean;
  confirm: boolean;
  outcome: Outcome;
  verified: boolean | null;
  recordIds: Record<string, string>;
  upstream: UpstreamWrite[];
  approval: Approval | null;
  durationMs: number;
}

const RETENTION_DAYS = 400;
const callerStore = new AsyncLocalStorage<Caller>();
const callStore = new AsyncLocalStorage<{ upstream: UpstreamWrite[]; approval: Approval | null }>();

let db: DatabaseSync | null = null;
let durable = false;
let inserts = 0;

/** Opens the journal: JOURNAL_PATH, else write-journal.sqlite beside OAUTH_STATE_PATH, else in memory (stdio, tests). */
export function initJournal(): { durable: boolean; error?: string } {
  if (db) return { durable };
  const explicit = process.env.JOURNAL_PATH?.trim();
  const state = process.env.OAUTH_STATE_PATH?.trim();
  const path = explicit || (state && state !== ':memory:' ? join(dirname(state), 'write-journal.sqlite') : ':memory:');
  try {
    db = open(path);
    durable = path !== ':memory:';
    return { durable };
  } catch (error) {
    // A journal that cannot open must not stop the shop's work: keep it in memory and say so in server_status.
    db = open(':memory:');
    durable = false;
    return { durable, error: error instanceof Error ? error.message : String(error) };
  }
}

function open(path: string): DatabaseSync {
  const d = new DatabaseSync(path);
  d.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA busy_timeout = 5000;
    CREATE TABLE IF NOT EXISTS write_journal (
      id TEXT PRIMARY KEY,
      at TEXT NOT NULL,
      tool TEXT NOT NULL,
      subject TEXT,
      client TEXT,
      dry_run INTEGER NOT NULL,
      confirm INTEGER NOT NULL,
      outcome TEXT NOT NULL,
      verified INTEGER,
      record_ids TEXT NOT NULL,
      upstream TEXT NOT NULL,
      duration_ms INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS write_journal_at ON write_journal(at);
    CREATE TABLE IF NOT EXISTS approval_nonce (nonce TEXT PRIMARY KEY, at TEXT NOT NULL);
  `);
  // Added in 4.5.0: a journal file from 4.4.0 gets the column in place.
  const columns = (d.prepare('PRAGMA table_info(write_journal)').all() as Array<{ name: string }>).map(c => c.name);
  if (!columns.includes('approval')) d.exec('ALTER TABLE write_journal ADD COLUMN approval TEXT');
  // Added in 4.9.0: the call's identity (repeat-guard.ts callIdentity, keyed), so a repeated create can be spotted.
  if (!columns.includes('args_hash')) d.exec('ALTER TABLE write_journal ADD COLUMN args_hash TEXT');
  d.exec('CREATE INDEX IF NOT EXISTS write_journal_identity ON write_journal (args_hash, at)');
  prune(d);
  return d;
}

function prune(d: DatabaseSync, now = Date.now()): void {
  d.prepare('DELETE FROM write_journal WHERE at < ?').run(new Date(now - RETENTION_DAYS * 86_400_000).toISOString());
  d.prepare('DELETE FROM approval_nonce WHERE at < ?').run(new Date(now - 86_400_000).toISOString());
}

function database(): DatabaseSync {
  if (!db) initJournal();
  return db!;
}

/** The caller of the current request (null in stdio and tests). */
export function currentCaller(): Caller | null {
  return callerStore.getStore() ?? null;
}

/** Marks how the current journaled call was approved. */
export function noteApproval(approval: Approval): void {
  const ctx = callStore.getStore();
  if (ctx) ctx.approval = approval;
}

/** An owner's approval runs its action once: false when the nonce was already used (kept on the volume for a day). */
export function consumeApprovalNonce(nonce: string): boolean {
  try {
    const r = database().prepare('INSERT OR IGNORE INTO approval_nonce (nonce, at) VALUES (?, ?)').run(nonce, new Date().toISOString());
    return Number(r.changes) === 1;
  } catch {
    return false;
  }
}

/** The HTTP layer runs each authenticated request as its caller. */
export function runAsCaller<T>(caller: Caller, fn: () => T): T {
  return callerStore.run(caller, fn);
}

const ID_VALUE = /^[A-Za-z0-9_-]{1,128}$/;

/**
 * Keeps a path's literal segments and its ID parameters (:id, :orderId...), masks every other parameter (:plate,
 * :vin, :email...), and keeps only the template for a path the catalog does not know.
 */
export function safePath(route: string, path: string): string {
  const template = route.replace(/^[A-Z]+ /, '');
  const concrete = path.split('?')[0];
  if (template.endsWith('(undocumented path)')) return template;
  const t = template.split('/');
  const c = concrete.replace(/^\/v3(?=\/)/, '').split('/');
  if (t.length !== c.length) return template;
  return t.map((seg, i) => !seg.startsWith(':') ? seg : (/(^:id$|Id$)/.test(seg) && ID_VALUE.test(c[i]) ? c[i] : seg)).join('/').slice(0, 300);
}

/** Called for every Shopmonkey write, and every failed call, made inside a journaled tool call; ignored outside one. */
export function recordUpstreamWrite(write: UpstreamWrite): void {
  const ctx = callStore.getStore();
  if (ctx && ctx.upstream.length < 50) ctx.upstream.push({ ...write, path: safePath(write.route, write.path) });
}

/** The record IDs among a tool's arguments: `id`, `*Id`, and the path parameters of a generic write. */
export function recordIdsOf(args: Record<string, unknown>): Record<string, string> {
  const out: Record<string, string> = {};
  const take = (key: string, value: unknown) => {
    if (typeof value === 'string' && ID_VALUE.test(value) && Object.keys(out).length < 12) out[key] = value;
  };
  for (const [key, value] of Object.entries(args)) if (key === 'id' || /Id$/.test(key)) take(key, value);
  const pathParams = args.pathParams;
  if (pathParams && typeof pathParams === 'object' && !Array.isArray(pathParams)) {
    for (const [key, value] of Object.entries(pathParams as Record<string, unknown>)) take(`path.${key}`, value);
  }
  return out;
}

function verifiedOf(result: { content?: unknown; isError?: unknown }): boolean | null {
  if (result.isError) return null;
  const first = Array.isArray(result.content) ? result.content[0] as { type?: string; text?: string } | undefined : undefined;
  if (!first || first.type !== 'text' || typeof first.text !== 'string' || !first.text.includes('"verified"')) return null;
  try {
    const parsed = JSON.parse(first.text) as { verified?: unknown };
    return typeof parsed.verified === 'boolean' ? parsed.verified : null;
  } catch {
    return null;
  }
}

/** A write with no answer, or a 5xx after it, may have been applied: the record must be read before anyone retries. */
const isUncertain = (u: UpstreamWrite) => u.access === 'write' && !u.ok && (u.code === 'uncertain' || u.code === 'timeout' || u.code === 'network' || u.status === null);

export function outcomeOf(isError: boolean, all: UpstreamWrite[]): Outcome {
  const upstream = all.filter(u => !u.noop);
  const done = upstream.filter(u => u.ok).length;
  if (upstream.some(isUncertain)) return 'uncertain';
  if (!isError) return done ? 'written' : upstream.length ? 'upstream_error' : 'no_write';
  if (done) return 'partial';
  return upstream.length ? 'upstream_error' : 'refused';
}

/**
 * Marks the latest upstream write of this call as a no-op: Shopmonkey refused it because the record already holds the
 * change (a label already assigned). The journal keeps the row, and outcomeOf counts it as neither written nor failed.
 */
export function markLastUpstreamNoop(): void {
  const ctx = callStore.getStore();
  const last = ctx?.upstream[ctx.upstream.length - 1];
  if (last && !last.ok) last.noop = true;
}

/** Runs one write-capable tool call and journals it, whatever happens. A journal failure never changes the result. */
export async function journalToolCall<R extends object>(
  tool: string, args: Record<string, unknown>, run: () => Promise<R>, identity: string | null = null,
): Promise<R> {
  const started = Date.now();
  const ctx = { upstream: [] as UpstreamWrite[], approval: null as Approval | null };
  const caller = callerStore.getStore() ?? null;
  const base = { tool, caller, dryRun: args.dryRun === true, confirm: args.confirm === true, recordIds: recordIdsOf(args), argsHash: identity };
  try {
    const result = await callStore.run(ctx, run);
    const r = result as { content?: unknown; isError?: unknown; resultType?: unknown };
    const outcome: Outcome = r.resultType === 'input_required' ? 'approval_requested' : outcomeOf(r.isError === true, ctx.upstream);
    write({ ...base, outcome, verified: verifiedOf(r), upstream: ctx.upstream, approval: ctx.approval, started });
    return result;
  } catch (error) {
    // A Shopmonkey refusal can reach here as a thrown error: it is the upstream's answer, not this server's fault.
    const upstreamError = (error instanceof Error && error.name === 'ShopmonkeyRequestError') || ctx.upstream.some(u => !u.ok);
    const outcome: Outcome = upstreamError ? outcomeOf(true, ctx.upstream) : ctx.upstream.some(u => u.ok) ? 'partial' : 'exception';
    const final: Outcome = outcome === 'refused' ? 'upstream_error' : outcome;
    write({ ...base, outcome: final, verified: null, upstream: ctx.upstream, approval: ctx.approval, started });
    throw error;
  }
}

function write(e: { tool: string; caller: Caller | null; dryRun: boolean; confirm: boolean; recordIds: Record<string, string>; argsHash: string | null; outcome: Outcome; verified: boolean | null; upstream: UpstreamWrite[]; approval: Approval | null; started: number }): void {
  try {
    const d = database();
    d.prepare(`INSERT INTO write_journal (id, at, tool, subject, client, dry_run, confirm, outcome, verified, record_ids, upstream, duration_ms, approval, args_hash)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
      randomUUID(), new Date(e.started).toISOString(), e.tool, e.caller?.subject ?? null, e.caller?.client ?? null,
      e.dryRun ? 1 : 0, e.confirm ? 1 : 0, e.outcome, e.verified === null ? null : e.verified ? 1 : 0,
      JSON.stringify(e.recordIds), JSON.stringify(e.upstream), Date.now() - e.started, e.approval, e.argsHash,
    );
    if (++inserts % 1000 === 0) prune(d);
  } catch (error) {
    process.stderr.write(`Write journal: could not record ${e.tool}: ${error instanceof Error ? error.message : String(error)}\n`);
  }
}

/**
 * The latest call of this tool with the same identity since the given time that wrote, or may have written
 * (written, uncertain, partial). Dry runs never count. Null when the journal cannot be read.
 */
export function recentWrite(identity: string, sinceIso: string): { at: string; outcome: Outcome; client: string | null; tool: string } | null {
  try {
    const row = database().prepare(`SELECT at, outcome, client, tool FROM write_journal WHERE args_hash = ? AND at >= ? AND dry_run = 0
      AND outcome IN ('written', 'uncertain', 'partial') ORDER BY at DESC LIMIT 1`).get(identity, sinceIso) as { at: string; outcome: Outcome; client: string | null; tool: string } | undefined;
    return row ?? null;
  } catch {
    return null;
  }
}

export interface JournalQuery { since?: string; until?: string; tool?: string; recordId?: string; outcome?: Outcome; limit?: number }

export function readJournal(q: JournalQuery = {}): { rows: JournalRow[]; matched: number } {
  const where: string[] = [];
  const params: Array<string | number> = [];
  if (q.since) { where.push('at >= ?'); params.push(q.since); }
  if (q.until) { where.push('at <= ?'); params.push(q.until); }
  if (q.tool) { where.push('tool = ?'); params.push(q.tool); }
  if (q.outcome) { where.push('outcome = ?'); params.push(q.outcome); }
  if (q.recordId) {
    // _ is a LIKE wildcard and may appear in an ID: escape it so the match is exact.
    const id = q.recordId.replace(/[\\%_]/g, c => `\\${c}`);
    where.push("(record_ids LIKE ? ESCAPE '\\' OR upstream LIKE ? ESCAPE '\\' OR upstream LIKE ? ESCAPE '\\')");
    params.push(`%"${id}"%`, `%/${id}"%`, `%/${id}/%`);
  }
  const clause = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const d = database();
  const matched = Number((d.prepare(`SELECT COUNT(*) AS n FROM write_journal ${clause}`).get(...params) as { n: number }).n);
  const limit = Math.min(Math.max(Math.floor(q.limit ?? 50), 1), 200);
  const rows = d.prepare(`SELECT * FROM write_journal ${clause} ORDER BY at DESC LIMIT ?`).all(...params, limit) as Array<Record<string, unknown>>;
  return {
    matched,
    rows: rows.map(r => ({
      id: String(r.id), at: String(r.at), tool: String(r.tool),
      subject: r.subject === null ? null : String(r.subject), client: r.client === null ? null : String(r.client),
      dryRun: r.dry_run === 1, confirm: r.confirm === 1, outcome: String(r.outcome) as Outcome,
      verified: r.verified === null ? null : r.verified === 1,
      recordIds: JSON.parse(String(r.record_ids)) as Record<string, string>,
      upstream: JSON.parse(String(r.upstream)) as UpstreamWrite[],
      approval: (r.approval ?? null) as Approval | null,
      durationMs: Number(r.duration_ms),
    })),
  };
}

export function journalStatus(): { durable: boolean; rows: number; lastAt: string | null; retentionDays: number } {
  try {
    const d = database();
    const row = d.prepare('SELECT COUNT(*) AS n, MAX(at) AS last FROM write_journal').get() as { n: number; last: string | null };
    return { durable, rows: Number(row.n), lastAt: row.last ?? null, retentionDays: RETENTION_DAYS };
  } catch {
    return { durable, rows: 0, lastAt: null, retentionDays: RETENTION_DAYS };
  }
}

export function closeJournal(): void {
  try { db?.close(); } catch { /* closing at shutdown */ }
  db = null;
  durable = false;
}

/** Test hook: a fresh in-memory journal. */
export function resetJournal(): void {
  closeJournal();
  db = open(':memory:');
}
