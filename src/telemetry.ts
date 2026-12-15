import * as Sentry from '@sentry/node';

// Error reporting to Sentry, so a failure reaches the owner without anyone reading Railway logs. Off unless SENTRY_DSN
// is set (tests and stdio clients never report). What is sent: an error's type and message, the tool name, the
// documented route template, the HTTP status and Shopmonkey's error code. Never sent: tool arguments, tool results,
// Shopmonkey response bodies, request headers or IP addresses, breadcrumbs.

let enabled = false;
const MAX_TEXT = 300;
// One event per kind of upstream failure per window: a Shopmonkey outage must not turn into hundreds of events.
const WINDOW_MS = 10 * 60_000;
const lastSent = new Map<string, number>();

export function initTelemetry(release: string): boolean {
  const dsn = process.env.SENTRY_DSN;
  if (!dsn || enabled) return enabled;
  Sentry.init({
    dsn,
    release: `shopmonkey-mcp-server@${release}`,
    environment: process.env.SENTRY_ENVIRONMENT || 'production',
    // Collect nothing beyond the error itself (Sentry 11 replaced sendDefaultPii with dataCollection).
    dataCollection: {
      userInfo: false, cookies: false, httpHeaders: false, httpBodies: [], urlQueryParams: false,
      genAI: { inputs: false, outputs: false }, mcp: { inputs: false, outputs: false }, databaseQueryData: false,
    },
    // Only crash and rejection capture: no HTTP, database or framework instrumentation, no tracing.
    defaultIntegrations: false,
    enableRuntimeChannelInjection: false,
    integrations: [
      Sentry.onUncaughtExceptionIntegration(),
      // strict: an unhandled rejection still crashes the process after it is reported, and Railway restarts it.
      Sentry.onUnhandledRejectionIntegration({ mode: 'strict' }),
      Sentry.linkedErrorsIntegration(),
      Sentry.dedupeIntegration(),
    ],
    maxBreadcrumbs: 0,
    beforeSend: scrub,
  });
  enabled = true;
  return true;
}

/** Drops everything that could carry shop or customer data; keeps the message, stack, tags and release. */
export function scrub<E extends Sentry.ErrorEvent>(event: E): E {
  delete event.request;
  delete event.user;
  delete event.breadcrumbs;
  delete event.extra;
  delete event.server_name;
  if (event.message) event.message = event.message.slice(0, MAX_TEXT);
  for (const ex of event.exception?.values ?? []) {
    if (ex.value) ex.value = ex.value.slice(0, MAX_TEXT);
    for (const frame of ex.stacktrace?.frames ?? []) delete frame.vars;
  }
  return event;
}

type Tags = Record<string, string | number | null | undefined>;
const clean = (tags: Tags): Record<string, string> =>
  Object.fromEntries(Object.entries(tags).filter(([, v]) => v !== null && v !== undefined).map(([k, v]) => [k, String(v).slice(0, 200)]));

function throttled(key: string, now: number): boolean {
  const last = lastSent.get(key);
  if (last !== undefined && now - last < WINDOW_MS) return true;
  if (lastSent.size > 500) lastSent.clear();
  lastSent.set(key, now);
  return false;
}

/**
 * What an error may say in a report. A Shopmonkey error's text can quote the provider's message (a customer or vehicle
 * name), and an MCP request error can quote the request: both are reduced to their class, status and code.
 */
export function reportableError(error: unknown, layer?: string): Error {
  if (!(error instanceof Error)) return new Error('non-Error value thrown');
  const status = (error as { status?: unknown }).status;
  const code = (error as { code?: unknown }).code;
  if (error.name === 'ShopmonkeyRequestError' || layer === 'mcp') {
    const safe = new Error([error.name, typeof status === 'number' ? `status ${status}` : null,
      typeof code === 'string' && /^[A-Za-z0-9_.-]{1,64}$/.test(code) ? `code ${code}` : null].filter(Boolean).join(' '));
    safe.name = error.name;
    safe.stack = `${safe.name}: ${safe.message}\n${(error.stack ?? '').split('\n').slice(1).join('\n')}`;
    return safe;
  }
  return error;
}

/** An exception this server did not expect (a tool handler threw, the HTTP layer failed). Never throws. */
export function reportException(error: unknown, tags: Tags = {}): void {
  if (!enabled) return;
  try {
    Sentry.captureException(reportableError(error, typeof tags.layer === 'string' ? tags.layer : undefined), { tags: clean(tags) });
  } catch { /* reporting must never change what the caller sees */ }
}

/**
 * A Shopmonkey call that failed in a way the owner should hear about: no answer, a 5xx, a 429 cool-down or the key
 * refused. 4xx answers to a single call (not found, validation) are normal tool traffic and are not reported.
 */
export interface UpstreamEvent { key: string; message: string; level: 'fatal' | 'error'; tags: Record<string, string> }

/** The event a Shopmonkey failure becomes, or null for ordinary 4xx traffic and repeats inside the 10-minute window. */
export function upstreamEvent(route: string, status: number | null, code: string | null, keyRefused: boolean, now = Date.now()): UpstreamEvent | null {
  // Requests refused by this server's own pause (cool-down, open circuit) were not sent: the event that caused the
  // pause was reported already.
  if (code === 'circuit_open' || code === 'cool_down' || code === 'paced') return null;
  if (code === 'circuit_opened') {
    return throttled('circuit opened', now) ? null : { key: 'circuit opened', message: 'Shopmonkey failed 5 times in a row: requests paused for 30 seconds', level: 'error', tags: clean({ kind: 'circuit opened', upstream_status: status ?? 'none' }) };
  }
  const kind = keyRefused ? 'key refused' : status === null ? 'no answer' : status === 429 ? 'rate limited' : status >= 500 ? `HTTP ${status}` : null;
  if (!kind) return null;
  // The route is part of the key for 5xx only: an outage or a refused key is one event, a broken route its own.
  const perRoute = !keyRefused && status !== null && status >= 500;
  const key = perRoute ? `${kind} ${route}` : kind;
  if (throttled(key, now)) return null;
  return {
    key,
    message: `Shopmonkey ${kind}${perRoute ? ` on ${route}` : ''}`,
    level: keyRefused ? 'fatal' : 'error',
    tags: clean({ upstream_route: route, upstream_status: status ?? 'none', upstream_code: code, kind }),
  };
}

/** Never throws: it runs inside the client's own error handling. */
export function reportUpstreamFailure(route: string, status: number | null, code: string | null, keyRefused: boolean, now = Date.now()): void {
  if (!enabled) return;
  try {
    const event = upstreamEvent(route, status, code, keyRefused, now);
    if (event) Sentry.captureMessage(event.message, { level: event.level, tags: event.tags });
  } catch { /* reporting must never change what the caller sees */ }
}

/** Sends what is queued before the process exits. */
export async function flushTelemetry(timeoutMs = 2000): Promise<void> {
  if (enabled) await Sentry.flush(timeoutMs).catch(() => undefined);
}

/** Test hook. */
export function resetTelemetryThrottle(): void {
  lastSent.clear();
}
