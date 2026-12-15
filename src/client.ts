import { backoff, circuitCheck, noteUpstreamFine, notePace, noteUpstreamTrouble, paceReserve, releaseProbe, resetResilience } from './resilience.js';
import { reportUpstreamFailure } from './telemetry.js';
import { failedPage } from './tools/read-page.js';
import { isSafeReadRequest, matchRoute } from './catalog/index.js';
import type { ResponseMeta, ShopmonkeyResponse } from './types/shopmonkey.js';
import { recordFailure, recordSuccess } from './status.js';
import { redactProviderCredentials } from './redact.js';

const RAW_BASE_URL = process.env.SHOPMONKEY_BASE_URL ?? 'https://api.shopmonkey.cloud/v3';
const BASE_URL = RAW_BASE_URL.replace(/\/+$/, '');
const MAX_RETRIES = 3;
const MAX_CONCURRENT = 5;
const REQUEST_TIMEOUT_MS = 30_000;
const RETRYABLE_STATUS_CODES = new Set([429, 500, 502, 503, 504]);
const MAX_RETRY_WAIT_MS = 30_000;
const MAX_WRITE_RETRY_WAIT_MS = 10_000;
// A Retry-After longer than this is not believed: the server would otherwise refuse everything until a restart.
const MAX_COOL_DOWN_MS = 120_000;

/** A failed Shopmonkey call, carrying the HTTP status and error code for server_status (never the body). */
/** A Shopmonkey record ID as it may stand in a path (the same form the scoped reads accept). */
export const RECORD_ID = /^[A-Za-z0-9_-]{1,128}$/;

export class ShopmonkeyRequestError extends Error {
  constructor(message: string, readonly status: number | null = null, readonly code: string | null = null) {
    super(message);
    this.name = 'ShopmonkeyRequestError';
  }
}

// Shopmonkey answers 403 with this code when the API key's owner no longer has a permission the route needs:
// a key acts with the role of the user who created it, so a role change or a deactivated owner shows up here.
export const ROLE_PERMISSION_CODE = 'API-472811';
const KEY_FIX = 'Fix: a Shopmonkey admin creates a new API key (Settings > Integration > API Keys) while signed in as an active admin user, '
  + 'puts it in SHOPMONKEY_API_KEY on the server and restarts the service.';

/** Error text for a 401 or 403 from Shopmonkey: what it means and how to fix it, instead of a bare code. */
export function authFailureMessage(status: 401 | 403, code: string | undefined, providerMessage: string | undefined, webAppRoute = false): string {
  const tag = code ? ` ${code}` : '';
  const said = providerMessage ? ` Shopmonkey said: "${providerMessage.slice(0, 200)}".` : '';
  if (status === 403 && webAppRoute) {
    return `Shopmonkey refused this web-app route for the API key (HTTP 403${tag}); it was not run. Many of the app's own routes `
      + 'are served only to a user signed in to the Shopmonkey app, not to an API key: do this one in the app. If it worked '
      + `through this server before, the key owner's role lost a permission. ${KEY_FIX}${said}`;
  }
  if (status === 401) {
    return `Shopmonkey rejected the API key (HTTP 401${tag}); the request was not run. The key is invalid, revoked or expired, `
      + `or the user who created it was deactivated. ${KEY_FIX}${said}`;
  }
  if (code === ROLE_PERMISSION_CODE) {
    return `Shopmonkey refused the request (HTTP 403${tag}); it was not run. The API key may not use this resource: either the key `
      + "owner's role lacks a permission this route needs (a key acts with the role of the user who created it), or the account "
      + 'does not include the feature (GET /tpi_scan answers this way without TPI). If routes that worked before now answer this, '
      + `the role lost a permission. ${KEY_FIX} Restoring the permission to that user's role also works.${said}`;
  }
  return `Shopmonkey refused the request (HTTP 403${tag}); it was not run. Either the account does not include this feature `
    + `(for example TPI scans), or the API key's owner's role lacks the permission. If routes that worked before now answer 403, `
    + `the role lost a permission. ${KEY_FIX}${said}`;
}

// Shopmonkey does not publish its rate limit. When it answers 429 with Retry-After, every request from this process
// holds until then instead of hitting the limit again (which only keeps the account locked out longer).
let coolDownUntil = 0;

/** Holds a request until a cool-down ends, before it takes a concurrency slot; fails fast when the hold is too long. */
async function waitOutCoolDown(maxWait: number): Promise<void> {
  const hold = coolDownUntil - Date.now();
  if (hold <= 0) return;
  if (hold > maxWait) {
    throw new ShopmonkeyRequestError(`Rate limited by Shopmonkey API: it asked to pause for ${Math.ceil(hold / 1000)} more seconds; the request was not run.`, 429, 'cool_down');
  }
  await sleep(hold);
}

/** Test hook: forget a cool-down, pacing and an open circuit left by an earlier test. */
export function resetRateLimitCoolDown(): void {
  coolDownUntil = 0;
  resetResilience();
}

/** Whether requests are held after a 429, and until when (for server_status). */
export function rateLimitStatus(now = Date.now()): { coolingDown: boolean; until: string | null } {
  return coolDownUntil > now ? { coolingDown: true, until: new Date(coolDownUntil).toISOString() } : { coolingDown: false, until: null };
}

let activeRequests = 0;
const requestQueue: Array<{ resolve: () => void }> = [];

async function acquireSlot(): Promise<void> {
  if (activeRequests < MAX_CONCURRENT) {
    activeRequests++;
    return;
  }
  return new Promise<void>((resolve) => {
    requestQueue.push({ resolve });
  });
}

function releaseSlot(): void {
  activeRequests--;
  const next = requestQueue.shift();
  if (next) {
    activeRequests++;
    next.resolve();
  }
}

function getApiKey(): string {
  const key = process.env.SHOPMONKEY_API_KEY;
  if (!key) {
    throw new Error(
      'SHOPMONKEY_API_KEY is not configured. ' +
      'Set it in your environment, .env file, or MCP client config. ' +
      'Create one at: Shopmonkey Settings > Integration > API Keys'
    );
  }
  return key;
}

export function getDefaultLocationId(): string | undefined {
  return process.env.SHOPMONKEY_LOCATION_ID || undefined;
}

async function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function parseRetryAfter(header: string | null, attempt: number): number {
  if (!header) return backoff(attempt);
  const seconds = parseInt(header, 10);
  if (!isNaN(seconds)) return seconds * 1000;
  const date = Date.parse(header);
  if (!isNaN(date)) return Math.max(0, date - Date.now());
  return backoff(attempt);
}

export function sanitizePathParam(value: string): string {
  return encodeURIComponent(value);
}

// ── Date filtering ───────────────────────────────────────────────────────────
//
// Shopmonkey's flat list endpoints (GET /order, GET /appointment, ...) accept
// date parameters but do not apply them: neither flat startDate/endDate query
// params nor a Mongo-style `where` JSON param change which records come back.
// The server answers with its default batch either way. This was found in
// production against a live shop by Andy Kimberle
// (AndyKimberle/shopmonkey-mcp-server); see docs/LIMITATIONS.md.
//
// So date filtering is done one of two ways, depending on the resource:
//   1. A /search endpoint, where structured where.<field>.gte/.lte filters do
//      work server-side (preferred — correct and cheap).
//   2. Client-side, by paginating the list and comparing each record's own
//      date field here.

/** True when `value` falls inside [startDate, endDate]. Absent bounds are open. */
export function isWithinDateRange(
  value: string | undefined | null,
  startDate?: string,
  endDate?: string
): boolean {
  if (!startDate && !endDate) return true;
  if (!value) return false;

  const ts = Date.parse(value);
  if (Number.isNaN(ts)) return false;

  if (startDate) {
    const startTs = Date.parse(toDateRangeBoundary(startDate, 'start'));
    if (!Number.isNaN(startTs) && ts < startTs) return false;
  }
  if (endDate) {
    const endTs = Date.parse(toDateRangeBoundary(endDate, 'end'));
    if (!Number.isNaN(endTs) && ts > endTs) return false;
  }
  return true;
}

/**
 * Widens a date-only value ("2026-08-18") to the correct edge of that whole day
 * so a range reads inclusively, and leaves a full ISO datetime untouched.
 */
export function toDateRangeBoundary(value: string, edge: 'start' | 'end'): string {
  if (/T\d/.test(value)) return value;
  return edge === 'start' ? `${value}T00:00:00.000Z` : `${value}T23:59:59.999Z`;
}

// ── Pagination ───────────────────────────────────────────────────────────────

const DEFAULT_PAGE_SIZE = 100;
const DEFAULT_MAX_RECORDS = 1000;

export interface FetchAllResult<T> {
  records: T[];
  /** True when the safety cap was hit before the API ran out of records. */
  truncated: boolean;
}

/**
 * Reads every page of a list endpoint, rather than a single capped fetch.
 *
 * A single capped GET is not safe to reason about here: identical requests to
 * these endpoints, seconds apart, have been observed returning different and
 * sometimes non-overlapping subsets of the same data, so "fetch 100 and filter"
 * silently undercounts and gives a different answer each time it runs. Reported
 * from production by Andy Kimberle (AndyKimberle/shopmonkey-mcp-server), whose
 * fork saw three identical revenue queries return three different totals.
 *
 * Paging until the data is exhausted removes the dependence on where an
 * arbitrary cutoff lands. Termination, in order of preference:
 *   - `meta.hasMore === false` — the API's own end-of-data signal
 *   - a short page — the conventional fallback when meta is absent
 *   - `maxRecords` — a safety cap so a very large shop cannot page forever,
 *     reported back as `truncated` so callers can say the answer is partial
 *
 * Records are de-duplicated by id, since the reordering described above can
 * surface the same record on two pages. `skip` (not the de-duplicated count)
 * drives the loop, so dedupe can never stall it.
 */
export async function fetchAllRecords<T extends { id?: unknown }>(
  path: string,
  params?: QueryParams,
  options?: { pageSize?: number; maxRecords?: number }
): Promise<FetchAllResult<T>> {
  const pageSize = options?.pageSize ?? DEFAULT_PAGE_SIZE;
  const maxRecords = options?.maxRecords ?? DEFAULT_MAX_RECORDS;

  const records: T[] = [];
  const seenIds = new Set<unknown>();
  let skip = 0;
  let moreRemain = false;

  while (skip < maxRecords) {
    const limit = Math.min(pageSize, maxRecords - skip);

    const { data: page, meta } = await shopmonkeyRequestWithMeta<T[]>('GET', path, undefined, {
      ...params,
      limit: String(limit),
      skip: String(skip),
    });

    if (!Array.isArray(page) || page.length === 0) {
      moreRemain = false;
      break;
    }

    for (const record of page) {
      const id = record?.id;
      if (id !== undefined) {
        if (seenIds.has(id)) continue;
        seenIds.add(id);
      }
      records.push(record);
    }

    skip += page.length;

    if (meta?.hasMore === false) { moreRemain = false; break; }
    if (page.length < limit) { moreRemain = false; break; }
    moreRemain = true;
  }

  return { records, truncated: moreRemain && skip >= maxRecords };
}

export interface RequestResult<T> {
  data: T;
  meta?: ResponseMeta;
}

/** Query values; an array is sent as repeated keys (provider=A&provider=B), which is what Shopmonkey parses as a list. */
export type QueryParams = Record<string, string | string[]>;

/** JSON body: an object for most routes, an array for the few that take a list. */
export type RequestBody = Record<string, unknown> | unknown[];

export interface RequestOptions {
  /** Return `data: null` instead of failing when a successful write answers without a payload. */
  allowEmptyData?: boolean;
  /** A read whose documented answer can be `success` alone (VIN validation, no SKU match): return `data: null`. */
  emptyReadIsAnswer?: boolean;
}

/** A non-JSON answer (for example a PDF), returned instead of failing the JSON parse. */
export interface BinaryPayload {
  contentType: string;
  byteLength: number;
  base64: string;
}

const MAX_BINARY_BYTES = 10 * 1024 * 1024;

export async function shopmonkeyRequest<T>(
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE',
  path: string,
  body?: RequestBody,
  params?: QueryParams
): Promise<T> {
  const result = await shopmonkeyRequestWithMeta<T>(method, path, body, params);
  return result.data;
}

/**
 * Same request as {@link shopmonkeyRequest}, but keeps the response envelope's
 * `meta` block. List endpoints report `meta.hasMore` and `meta.total` there;
 * plain shopmonkeyRequest discards them, which leaves a caller with no reliable
 * way to know whether it has seen every page.
 */
export async function shopmonkeyRequestWithMeta<T>(
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE',
  path: string,
  body?: RequestBody,
  params?: QueryParams,
  options: RequestOptions = {}
): Promise<RequestResult<T>> {
  const apiKey = getApiKey();
  try {
    // A failing Shopmonkey is not hammered: after repeated failures requests are refused for a short pause.
    const gate = circuitCheck();
    if (!gate.allowed) {
      throw new ShopmonkeyRequestError(`Shopmonkey is failing (${gate.failures} failures in a row); the request was not run. Retry in ${gate.retryInSeconds} seconds.`, 503, 'circuit_open');
    }
    // Wait out a cool-down before taking a slot, so held requests do not block the others.
    const maxWait = isSafeReadRequest(method, path) ? MAX_RETRY_WAIT_MS : MAX_WRITE_RETRY_WAIT_MS;
    await waitOutCoolDown(maxWait);
    // A nearly spent minute: take a turn at the limit's pace, or refuse rather than send late (a late write could
    // outlive its caller, who might send it again).
    const turn = paceReserve(maxWait);
    if (turn === null) {
      throw new ShopmonkeyRequestError('Shopmonkey\'s rate limit is nearly spent for this minute; the request was not run. Retry in a minute.', 429, 'paced');
    }
    if (turn > 0) await sleep(turn);
    await acquireSlot();
    let result: RequestResult<T>;
    const sink: { status: number | null } = { status: null };
    try {
      result = await shopmonkeyRequestInner<T>(apiKey, method, path, body, params, options, sink);
    } finally {
      releaseSlot();
    }
    noteUpstreamFine();
    recordSuccess(method, path, new Date(), sink.status);
    return redactProviderCredentials(result);
  } catch (error) {
    if (error instanceof ShopmonkeyRequestError) {
      // Trouble at Shopmonkey: no answer, or a 5xx (a write's 5xx too: it was sent and Shopmonkey failed).
      const trouble = (error.status === null && (error.code === 'timeout' || error.code === 'network'))
        || (error.status !== null && error.status >= 500 && error.code !== 'circuit_open');
      if (trouble) {
        if (noteUpstreamTrouble()) reportUpstreamFailure('circuit', error.status, 'circuit_opened', false);
      } else if (error.status !== null && error.status >= 400 && error.status < 500 && error.status !== 429) {
        noteUpstreamFine(); // Shopmonkey answered: it is up.
      } else if (error.code !== 'circuit_open') {
        releaseProbe(); // no verdict (a 429, a local error): let the next request probe
      }
      recordFailure(method, path, error.status, error.code);
    } else {
      releaseProbe();
      recordFailure(method, path, null, null);
    }
    throw error;
  }
}

async function shopmonkeyRequestInner<T>(
  apiKey: string,
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE',
  path: string,
  body?: RequestBody,
  params?: QueryParams,
  options: RequestOptions = {},
  sink: { status: number | null } = { status: null }
): Promise<RequestResult<T>> {
  let url: URL;
  try {
    url = new URL(`${BASE_URL}${path}`);
  } catch {
    throw new ShopmonkeyRequestError(`Invalid API URL: ${BASE_URL}${path}. Check SHOPMONKEY_BASE_URL configuration.`, null, 'invalid_url');
  }

  if (params) {
    for (const [key, value] of Object.entries(params)) {
      if (Array.isArray(value)) {
        for (const item of value) url.searchParams.append(key, item);
      } else if (value !== undefined && value !== '') {
        url.searchParams.set(key, value);
      }
    }
  }

  const headers: Record<string, string> = {
    'Authorization': `Bearer ${apiKey}`,
  };
  if (body) {
    headers['Content-Type'] = 'application/json';
  }

  let lastError: Error | null = null;
  // Only reads (GET and the documented search/lookup POSTs) are retried: an uncertain mutation never is.
  const safeRetry = isSafeReadRequest(method, path);

  const maxWait = safeRetry ? MAX_RETRY_WAIT_MS : MAX_WRITE_RETRY_WAIT_MS;

  for (let attempt = 0; attempt < MAX_RETRIES; attempt++) {
    let response: Response;

    await waitOutCoolDown(maxWait);

    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);

    try {
      response = await fetch(url.toString(), {
        method,
        headers,
        body: body ? JSON.stringify(body) : undefined,
        signal: controller.signal,
      });
      notePace(response.headers);
    } catch (error) {
      const timedOut = error instanceof DOMException && error.name === 'AbortError';
      if (timedOut) {
        lastError = new Error(`Request timed out after ${REQUEST_TIMEOUT_MS / 1000}s`);
      } else {
        lastError = error instanceof Error ? error : new Error(String(error));
      }
      if (!safeRetry) throw new ShopmonkeyRequestError('Mutation outcome uncertain after network failure; reconcile the native record before retrying.', null, timedOut ? 'timeout' : 'network');
      if (attempt < MAX_RETRIES - 1) {
        await sleep(backoff(attempt));
        continue;
      }
      throw new ShopmonkeyRequestError(`Network error after ${MAX_RETRIES} attempts: ${lastError.message}`, null, timedOut ? 'timeout' : 'network');
    } finally {
      clearTimeout(timeoutId);
    }

    if (RETRYABLE_STATUS_CODES.has(response.status)) {
      // 429 is Shopmonkey's rate limiter turning the request away before it runs, so a write can wait
      // and go again too. A 5xx after a write leaves its outcome unknown: that one is never resent.
      if (!safeRetry && response.status !== 429) throw new ShopmonkeyRequestError('Mutation outcome uncertain after HTTP '+response.status+'; reconcile the native record before retrying.', response.status, 'uncertain');
      const retryAfter = response.headers.get('Retry-After');
      const waitMs = parseRetryAfter(retryAfter, attempt);
      if (response.status === 429 && retryAfter !== null) coolDownUntil = Math.max(coolDownUntil, Date.now() + Math.min(Math.max(waitMs, 0), MAX_COOL_DOWN_MS));
      // A write gets one short retry: a long sleep could outlive the caller, who may then send the change again.
      const lastAttempt = safeRetry ? MAX_RETRIES - 1 : 1;

      if (attempt < lastAttempt && waitMs <= maxWait) {
        await sleep(waitMs);
        continue;
      }

      if (response.status === 429) {
        const wait = retryAfter === null ? 'Retry later.' : /^\d+$/.test(retryAfter.trim()) ? `Retry after ${retryAfter.trim()} seconds.` : `Retry after ${retryAfter}.`;
        throw new ShopmonkeyRequestError(`Rate limited by Shopmonkey API after ${attempt + 1} attempt(s); the request was not run. ${wait}`, 429, 'rate_limited');
      }
      lastError = new ShopmonkeyRequestError(`Shopmonkey API returned ${response.status} after ${attempt + 1} attempt(s)`, response.status, null);
      break;
    }

    if (!response.ok) {
      const text = await response.text();
      let errorMessage: string;
      let errorCode: string | undefined;
      let providerMessage: string | undefined;

      try {
        const errorData = JSON.parse(text) as ShopmonkeyResponse<unknown>;
        providerMessage = typeof errorData.message === 'string' ? errorData.message : undefined;
        errorMessage = errorData.message ?? `HTTP ${response.status}`;
        errorCode = typeof errorData.code === 'string' ? errorData.code : undefined;
      } catch {
        errorMessage = text || `HTTP ${response.status} ${response.statusText}`;
      }

      if (response.status === 401 || response.status === 403) {
        const webApp = Boolean(matchRoute(method, path.split('?')[0])?.source);
        throw new ShopmonkeyRequestError(authFailureMessage(response.status, errorCode, providerMessage, webApp), response.status, errorCode ?? null);
      }
      throw new ShopmonkeyRequestError(
        errorCode
          ? `Shopmonkey API error [${errorCode}]: ${errorMessage}`
          : `Shopmonkey API error: ${errorMessage}`,
        response.status, errorCode ?? null
      );
    }

    sink.status = response.status;
    const read = method === 'GET' || path === '/timesheet/search';
    if (response.status === 204 || response.headers.get('content-length') === '0') {
      if (read) throw new ShopmonkeyRequestError('Shopmonkey read incomplete: empty HTTP response', response.status, 'incomplete_read');
      return { data: undefined as T };
    }

    // Documents such as order and purchase-order PDFs come back as files, not JSON envelopes.
    const contentType = response.headers.get('content-type') ?? '';
    if (/^(application\/(pdf|octet-stream|zip)|image\/|audio\/|video\/)/i.test(contentType)) {
      const bytes = new Uint8Array(await response.arrayBuffer());
      if (bytes.byteLength > MAX_BINARY_BYTES) {
        throw new ShopmonkeyRequestError(`Shopmonkey returned ${bytes.byteLength} bytes of ${contentType}; larger than the ${MAX_BINARY_BYTES}-byte limit`, response.status, 'too_large');
      }
      const payload: BinaryPayload = { contentType, byteLength: bytes.byteLength, base64: Buffer.from(bytes).toString('base64') };
      return { data: payload as T };
    }

    let data: ShopmonkeyResponse<T>;
    try {
      data = await response.json() as ShopmonkeyResponse<T>;
    } catch {
      throw new ShopmonkeyRequestError(`Invalid JSON response from Shopmonkey API (HTTP ${response.status})`, response.status, 'invalid_json');
    }

    // A partial HTTP result or an unsuccessful envelope cannot prove an empty page.
    if (read) {
      const result = data as unknown as Record<string, unknown>;
      if (response.status !== 200 || !result || typeof result.success !== 'boolean'
          || (result.success && failedPage(result))) {
        throw new ShopmonkeyRequestError('Shopmonkey read incomplete: partial or invalid provider response', response.status, 'incomplete_read');
      }
      // Never discard paging evidence supplied outside the usual meta object.
      if (result.success && Array.isArray(data.data)) {
        const keys = ['total', 'totalCount', 'hasMore', 'has_more', 'limit', 'skip', 'offset',
          'nextCursor', 'nextPage', 'next'];
        for (const key of keys) {
          if (!(key in result)) continue;
          if (data.meta === undefined) data.meta = {};
          if (!data.meta || typeof data.meta !== 'object' || Array.isArray(data.meta)
              || (key in data.meta && data.meta[key] !== result[key])) {
            throw new ShopmonkeyRequestError('Shopmonkey read incomplete: conflicting paging evidence', response.status, 'incomplete_read');
          }
          data.meta[key] = result[key];
        }
      }
    }

    if (!data.success) {
      throw new ShopmonkeyRequestError(
        data.code
          ? `Shopmonkey API error [${data.code}]: ${data.message ?? 'Unknown error'}`
          : `Shopmonkey API error: ${data.message ?? 'Unknown error'}`,
        response.status, typeof data.code === 'string' ? data.code : null
      );
    }

    if (data.data === undefined || data.data === null) {
      // A delete often answers { success: true } alone; that is a completed delete, not a failure.
      if ((options.allowEmptyData || method === 'DELETE') && !read) return { data: null as T, meta: data.meta };
      if (options.emptyReadIsAnswer) return { data: null as T, meta: data.meta };
      throw new ShopmonkeyRequestError('Shopmonkey API returned success but no data', response.status, 'no_data');
    }

    return { data: data.data, meta: data.meta };
  }

  throw lastError ?? new Error('Request failed after maximum retries');
}

/**
 * POST-body equivalent of {@link fetchAllRecords}, for the `/search` endpoints.
 *
 * Shopmonkey's search routes take their paging in the request body rather than
 * the query string, so the GET helper above cannot drive them. The termination
 * and de-duplication rules are identical, and for the same reason: these
 * endpoints reorder between identical calls, so a single capped page is an
 * arbitrary sample rather than a prefix.
 */
export async function fetchAllRecordsPost<T extends { id?: unknown }>(
  path: string,
  body?: Record<string, unknown>,
  options?: { pageSize?: number; maxRecords?: number }
): Promise<FetchAllResult<T>> {
  const pageSize = options?.pageSize ?? DEFAULT_PAGE_SIZE;
  const maxRecords = options?.maxRecords ?? DEFAULT_MAX_RECORDS;

  const records: T[] = [];
  const seenIds = new Set<unknown>();
  let skip = 0;
  let moreRemain = false;
  // Guards against an endpoint that ignores `skip` and replays the same window
  // forever: without this the loop would spin to maxRecords learning nothing.
  let barrenPages = 0;

  while (skip < maxRecords) {
    const limit = Math.min(pageSize, maxRecords - skip);

    const { data: page, meta } = await shopmonkeyRequestWithMeta<T[]>('POST', path, {
      ...body,
      limit,
      skip,
    });

    if (!Array.isArray(page) || page.length === 0) {
      moreRemain = false;
      break;
    }

    let added = 0;
    for (const record of page) {
      const id = record?.id;
      if (id !== undefined) {
        if (seenIds.has(id)) continue;
        seenIds.add(id);
      }
      records.push(record);
      added++;
    }

    skip += page.length;

    if (meta?.hasMore === false) { moreRemain = false; break; }
    if (page.length < limit) { moreRemain = false; break; }

    barrenPages = added === 0 ? barrenPages + 1 : 0;
    if (barrenPages >= 3) { moreRemain = false; break; }

    moreRemain = true;
  }

  return { records, truncated: moreRemain && skip >= maxRecords };
}
