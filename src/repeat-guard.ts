// Double-write protection. A create sent twice makes two payments, two orders, two notes: Shopmonkey takes no
// idempotency key. A call identical to one that wrote (or may have written) in the last 10 minutes is refused, and so is
// one identical to a call still running; nothing is sent. `repeat: true` lets a deliberate second copy through.
import { createHmac, randomBytes } from 'node:crypto';
import { recentWrite } from './journal.js';
import { findRoute, type RouteSpec } from './catalog/index.js';
import { NAMED_ROUTES } from './tools/route-tools.js';

export const REPEAT_WINDOW_MS = 10 * 60_000;

const NAMED = new Map(NAMED_ROUTES.map(([name, routeId]) => [name, routeId]));
// POSTs that are repeated on purpose within minutes: clocking in, out and in again.
const REPEATABLE_POST = /\/timesheet\/clock_(in|out)$/;

/** Tools that create a record, move money or send something: running them twice makes a second copy. */
export const CREATE_TOOLS: ReadonlySet<string> = new Set([
  'create_order', 'create_payment', 'record_internal_payment', 'record_refund', 'create_part_return', 'create_customer', 'create_vehicle',
  'create_appointment', 'create_inspection', 'create_inventory_part', 'create_canned_service', 'create_webhook',
  'create_order_authorization', 'add_service_to_order', 'add_part_to_service', 'add_labor_to_service',
  'add_fee_to_service', 'add_tire_to_service', 'add_subcontract_to_service', 'add_internal_note', 'send_message',
  'add_customer_email', 'add_inspection_item', 'add_inspection_item_file', 'add_inspection_status_detail',
  'add_order_file', 'add_canned_service_fee', 'add_canned_service_labor', 'add_canned_service_part',
  'add_canned_service_subcontract', 'add_canned_service_tire', 'record_vehicle_mileage', 'execute_api_write',
]);

/** One record per order by nature: repeat is not offered for it and does not open the guard. */
export const takesRepeat = (tool: string): boolean => CREATE_TOOLS.has(tool) && tool !== 'record_internal_payment';

export const REPEAT_ARGUMENT = {
  type: 'boolean',
  description: 'true only when this exact record must be made again (a second identical part, note or payment). Without it, a call identical to one written in the last 10 minutes is refused and nothing is sent.',
} as const;

/** The catalog route a call sends: a named route tool's, or execute_api_write's routeId (or method and path). */
function routeOf(tool: string, input: Record<string, unknown>): RouteSpec | undefined {
  if (tool === 'execute_api_write') return findRoute(input);
  const id = NAMED.get(tool);
  return id ? findRoute({ routeId: id }) : undefined;
}

/** Whether this call is one the guard checks: a create tool (for execute_api_write, a POST), not a dry run. */
export function guarded(tool: string, input: Record<string, unknown>): boolean {
  if (!CREATE_TOOLS.has(tool) || input.dryRun === true || (input.repeat === true && takesRepeat(tool))) return false;
  if (tool !== 'execute_api_write') return true;
  const route = routeOf(tool, input);
  return route?.method === 'POST' && !REPEATABLE_POST.test(route.path);
}

const canonical = (v: unknown): unknown => Array.isArray(v) ? v.map(canonical)
  : v && typeof v === 'object' ? Object.fromEntries(Object.keys(v as object).sort().map(k => [k, canonical((v as Record<string, unknown>)[k])])) : v;

// Keyed, so the stored identity cannot be turned back into argument values (an amount, an email) by trying guesses:
// the key comes from OAUTH_SIGNING_SECRET, or is random per process when it is unset.
let identityKey: Buffer | null = null;
function key(): Buffer {
  if (!identityKey) {
    const secret = process.env.OAUTH_SIGNING_SECRET ?? '';
    identityKey = Buffer.byteLength(secret) >= 32 ? createHmac('sha256', secret).update('shopmonkey-mcp call identity v1').digest() : randomBytes(32);
  }
  return identityKey;
}

/**
 * What a call does, whatever tool sends it: for a catalog route (a named route tool or execute_api_write) the route
 * and its path parameters, query and body, so add_part_to_service and execute_api_write POST /order/:orderId/... are
 * one call; for other tools the tool and its arguments. confirm, repeat and dryRun are left out.
 */
export function callIdentity(tool: string, input: Record<string, unknown>): string {
  const { confirm: _c, repeat: _r, dryRun: _d, ...rest } = input;
  const route = routeOf(tool, input);
  let subject: unknown;
  if (route) {
    const params: Record<string, unknown> = {};
    const given = (tool === 'execute_api_write' ? (rest.pathParams ?? {}) : rest) as Record<string, unknown>;
    for (const p of route.pathParams) params[p.name] = given[p.name] === undefined ? undefined : String(given[p.name]);
    subject = { route: route.id, pathParams: params, query: rest.query ?? null, body: rest.body ?? null };
  } else {
    subject = { tool, args: rest };
  }
  return createHmac('sha256', key()).update(JSON.stringify(canonical(subject))).digest('hex');
}

/** For tests: forget the identity key (a changed OAUTH_SIGNING_SECRET takes effect). */
export function resetIdentityKey(): void {
  identityKey = null;
}

const running = new Set<string>();

/**
 * Why this call must not run, or null. On null the call is marked as running: pass the returned release to finally.
 */
export function claimCall(tool: string, input: Record<string, unknown>, now = Date.now()): { refusal: string } | { release: () => void } {
  const none = { release: () => {} };
  if (!guarded(tool, input)) return none;
  const id = callIdentity(tool, input);
  if (running.has(id)) {
    return { refusal: `an identical ${tool} call is running right now; nothing was sent. Wait for its answer, then read the record.` };
  }
  const earlier = recentWrite(id, new Date(now - REPEAT_WINDOW_MS).toISOString());
  if (earlier) {
    const when = new Date(earlier.at).toLocaleTimeString('en-US', { timeZone: 'America/Chicago', hour: 'numeric', minute: '2-digit' });
    const how = earlier.outcome === 'written' ? 'was written' : earlier.outcome === 'uncertain' ? 'may have been written (its answer never came)' : 'was partly written';
    const what = earlier.tool === tool ? `the same ${tool} with the same arguments` : `the same request, sent through ${earlier.tool},`;
    return {
      refusal: `${what} ${how} at ${when} CT${earlier.client ? ` by ${earlier.client}` : ''}; nothing was sent. `
        + 'Read the record (get_write_journal shows the call).'
        + (takesRepeat(tool) ? ' If a second copy is really wanted, repeat the call with repeat: true.' : ''),
    };
  }
  running.add(id);
  return { release: () => { running.delete(id); } };
}

export function resetRepeatGuard(): void {
  running.clear();
}
