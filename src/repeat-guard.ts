// Double-write protection. A create sent twice makes two payments, two orders, two notes: Shopmonkey takes no
// idempotency key. A call identical to one that wrote (or may have written) in the last 10 minutes is refused, and so is
// one identical to a call still running; nothing is sent. `repeat: true` lets a deliberate second copy through.
import { argsHash } from './args-hash.js';
import { recentWrite } from './journal.js';

export const REPEAT_WINDOW_MS = 10 * 60_000;

/** Tools that create a record, move money or send something: running them twice makes a second copy. */
export const CREATE_TOOLS: ReadonlySet<string> = new Set([
  'create_order', 'create_payment', 'record_refund', 'create_part_return', 'create_customer', 'create_vehicle',
  'create_appointment', 'create_inspection', 'create_inventory_part', 'create_canned_service', 'create_webhook',
  'create_order_authorization', 'add_service_to_order', 'add_part_to_service', 'add_labor_to_service',
  'add_fee_to_service', 'add_tire_to_service', 'add_subcontract_to_service', 'add_internal_note', 'send_message',
  'add_customer_email', 'add_inspection_item', 'add_inspection_item_file', 'add_inspection_status_detail',
  'add_order_file', 'add_canned_service_fee', 'add_canned_service_labor', 'add_canned_service_part',
  'add_canned_service_subcontract', 'add_canned_service_tire', 'record_vehicle_mileage', 'execute_api_write',
]);

export const REPEAT_ARGUMENT = {
  type: 'boolean',
  description: 'true only when this exact record must be made again (a second identical part, note or payment). Without it, a call identical to one written in the last 10 minutes is refused and nothing is sent.',
} as const;

/** Whether this call is one the guard checks: a create tool (for execute_api_write, a POST), not a dry run. */
export function guarded(tool: string, input: Record<string, unknown>): boolean {
  if (!CREATE_TOOLS.has(tool) || input.dryRun === true || input.repeat === true) return false;
  if (tool !== 'execute_api_write') return true;
  const method = typeof input.method === 'string' ? input.method : typeof input.routeId === 'string' ? input.routeId.split(' ')[0] : '';
  return method.toUpperCase() === 'POST';
}

const running = new Set<string>();

/**
 * Why this call must not run, or null. On null the call is marked as running: pass the returned release to finally.
 */
export function claimCall(tool: string, input: Record<string, unknown>, now = Date.now()): { refusal: string } | { release: () => void } {
  const none = { release: () => {} };
  if (!guarded(tool, input)) return none;
  const key = argsHash(tool, input);
  if (running.has(key)) {
    return { refusal: `an identical ${tool} call is running right now; nothing was sent. Wait for its answer, then read the record.` };
  }
  const earlier = recentWrite(tool, key, new Date(now - REPEAT_WINDOW_MS).toISOString());
  if (earlier) {
    const when = new Date(earlier.at).toLocaleTimeString('en-US', { timeZone: 'America/Chicago', hour: 'numeric', minute: '2-digit' });
    const how = earlier.outcome === 'written' ? 'was written' : earlier.outcome === 'uncertain' ? 'may have been written (its answer never came)' : 'was partly written';
    return {
      refusal: `the same ${tool} with the same arguments ${how} at ${when} CT${earlier.client ? ` by ${earlier.client}` : ''}; nothing was sent. `
        + 'Read the record (get_write_journal shows the call). If a second copy is really wanted, repeat the call with repeat: true.',
    };
  }
  running.add(key);
  return { release: () => { running.delete(key); } };
}

export function resetRepeatGuard(): void {
  running.clear();
}
