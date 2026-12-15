import { matchRoute, routeAccess } from './catalog/index.js';

// What the server last saw from Shopmonkey, kept in memory for the server_status tool. Only the time, the
// documented route template (never the concrete path, which carries record IDs), the HTTP status and
// Shopmonkey's error code are kept: no bodies, no messages, no keys.

export interface CallRecord {
  at: string;
  /** "<METHOD> <documented path template>", or "<METHOD> (undocumented path)". */
  route: string;
  access: 'read' | 'write';
}

export interface FailureRecord extends CallRecord {
  /** HTTP status Shopmonkey answered with; null when no answer arrived (timeout, network). */
  status: number | null;
  /** Shopmonkey's error code (API-xxxxxx) or this server's own (timeout, network, rate_limited, ...); null when none. */
  code: string | null;
}

let lastSuccess: CallRecord | null = null;
let lastFailure: FailureRecord | null = null;
// The last time the key itself was refused (401, or 403 with the role-permission code). Kept apart from
// lastFailure so a later 404, 429 or timeout cannot hide it; only a successful call clears it.
let lastKeyRefusal: FailureRecord | null = null;
const ROLE_PERMISSION_CODE = 'API-472811';

function routeClass(method: string, path: string): Omit<CallRecord, 'at'> {
  const route = matchRoute(method, path.split('?')[0]);
  if (route) return { route: `${route.method} ${route.path}`, access: routeAccess(route) };
  const verb = method.toUpperCase();
  return { route: `${verb} (undocumented path)`, access: verb === 'GET' ? 'read' : 'write' };
}

export function recordSuccess(method: string, path: string, at = new Date()): void {
  lastSuccess = { at: at.toISOString(), ...routeClass(method, path) };
  lastKeyRefusal = null;
}

export function recordFailure(method: string, path: string, status: number | null, code: string | null, at = new Date()): void {
  const safeCode = code && /^[A-Za-z0-9_.-]{1,64}$/.test(code) ? code : null;
  lastFailure = { at: at.toISOString(), ...routeClass(method, path), status, code: safeCode };
  if (status === 401 || (status === 403 && safeCode === ROLE_PERMISSION_CODE)) lastKeyRefusal = lastFailure;
}

export function callStatus(): { lastSuccess: CallRecord | null; lastFailure: FailureRecord | null; lastKeyRefusal: FailureRecord | null } {
  return { lastSuccess, lastFailure, lastKeyRefusal };
}

/** Test hook: forget calls recorded by an earlier test. */
export function resetCallStatus(): void {
  lastSuccess = null;
  lastFailure = null;
  lastKeyRefusal = null;
}
