import type { ToolAnnotations } from '@modelcontextprotocol/server';
import { findRoute, needsConfirmation, type RouteSpec } from './catalog/index.js';
import { NAMED_ROUTES } from './tools/route-tools.js';
import type { Tool } from './types/tools.js';

// What tools/list says about each tool beyond its schema: a display title and the MCP behaviour hints. Everything here
// is derived from the same facts the server acts on (the read/write split and the confirm gates), in this one place.

/**
 * Legacy tools that delete data, can notify a customer or send shop events to an outside URL need confirm: true, like
 * the catalog tools do (see needsConfirmation in src/catalog/index.ts).
 */
export const LEGACY_CONFIRM = new Set([
  'create_webhook', 'update_webhook', 'delete_webhook', 'delete_canned_service',
  'create_appointment', 'update_appointment',
  'remove_canned_service_fee', 'remove_canned_service_labor', 'remove_canned_service_part',
  'remove_canned_service_subcontract', 'remove_canned_service_tire',
]);

// server_status reads only this process's memory; the VIN and plate lookups call Shopmonkey's read-only validators.
const READ_TOOLS = new Set(['server_status', 'lookup_vehicle_by_vin', 'lookup_vehicle_by_plate']);
export const isRead = (name: string): boolean => /^(get_|list_|search_|report_)/.test(name) || READ_TOOLS.has(name);

// These answer from this process alone (the route catalog, the server's own memory): no outside system is touched.
const LOCAL_TOOLS = new Set(['server_status', 'search_api_routes', 'get_api_route', 'get_write_journal']);

/**
 * Writes that save a whole record back (receive_purchase_order saves the full PO form and raises stock): destructive
 * although no confirm gate applies (receiving with evidence is the shop's free work), and idempotent because they send
 * absolute values (the same totals again change nothing and are refused as "nothing to change").
 */
export const WHOLE_RECORD_SAVES = new Set(['receive_purchase_order']);

const namedRoutes = new Map<string, RouteSpec | undefined>(NAMED_ROUTES.map(([name, routeId]) => [name, findRoute({ routeId })]));

/**
 * True when a call can delete, move money, message a customer or change access: the tools behind a confirm gate, plus
 * the whole-record saves above. execute_api_write can reach any write, so it counts as one.
 */
export function isDestructiveTool(tool: Pick<Tool, 'name' | 'inputSchema'>): boolean {
  if (isRead(tool.name)) return false;
  if (tool.name === 'execute_api_write' || LEGACY_CONFIRM.has(tool.name) || WHOLE_RECORD_SAVES.has(tool.name)) return true;
  const route = namedRoutes.get(tool.name);
  // The same test route-tools.ts uses to give a named tool its confirm argument.
  if (route) return needsConfirmation(route, { action: 'delete' });
  // Legacy tools with a gate of their own (create_payment).
  return 'confirm' in (tool.inputSchema.properties ?? {});
}

/** True when the same call made twice leaves the shop as one call does: reads, PUT updates and deletions. */
export function isIdempotentTool(name: string): boolean {
  if (isRead(name) || WHOLE_RECORD_SAVES.has(name)) return true;
  const route = namedRoutes.get(name);
  if (route) return route.method === 'PUT' || route.method === 'DELETE';
  if (name === 'execute_api_write') return false;
  // Legacy writes: update_ and assign_ send a PUT, delete_ and remove_ a DELETE (or the PATCH soft delete);
  // create_, add_ and record_ POST a new record each time. lookup_vehicle_by_* send a GET to a validator: the name
  // rule above lists them as writes (hidden while writes are off), but repeating one changes nothing.
  return /^(update|assign|delete|remove|lookup)_/.test(name);
}

/** The hints for one tool; a title set in its definition wins over the derived one. */
export function toolAnnotations(tool: Pick<Tool, 'name' | 'inputSchema' | 'title'>): ToolAnnotations {
  return {
    title: tool.title ?? toolTitle(tool.name),
    readOnlyHint: isRead(tool.name),
    destructiveHint: isDestructiveTool(tool),
    idempotentHint: isIdempotentTool(tool.name),
    openWorldHint: !LOCAL_TOOLS.has(tool.name),
  };
}

// ── Titles ──────────────────────────────────────────────────────────────────

// Where the name alone does not read well as a title.
const TITLES: Record<string, string> = {
  server_status: 'Server status',
  remove_ai_label: 'Take an AI label off an order',
  get_write_journal: 'Write journal: what agents changed',
  search_api_routes: 'Search API routes',
  get_api_route: 'Describe an API route',
  get_api_data: 'Read any API route',
  execute_api_write: 'Write through any API route',
  search_help_center: 'Search the help center',
  get_help_article: 'Read a help center article',
  list_help_center: 'Browse the help center',
  lookup_vehicle_by_vin: 'Check a VIN',
  lookup_vehicle_by_plate: 'Check a license plate',
  list_vehicles_for_customer: "List a customer's vehicles",
  list_timeclock: 'List time clock events',
  list_labor: 'List labor on a service',
  list_workflow_orders: 'List orders in a workflow column',
  list_workflow_statuses: 'List workflow columns',
  list_inspection_quicknotes: 'List inspection quick notes',
  get_order_parts_summary: "Get an order's parts summary",
  get_part_availability: 'Check part availability',
  add_order_file: 'Attach a file to an order',
  add_inspection_item_file: 'Attach a photo or file to an inspection item',
  create_payment: 'Record a payment',
  record_internal_payment: "Close the shop's own invoice as internal",
  get_order_file: 'Get an order PDF as a file',
  send_message: 'Send a customer message',
  update_customer_phone: "Update a customer's phone number",
  remove_customer_phone: "Remove a customer's phone number",
  add_customer_email: "Add a customer's email",
  update_customer_email: "Update a customer's email",
  remove_customer_email: "Remove a customer's email",
};

const ACRONYMS: Record<string, string> = { api: 'API', pdf: 'PDF', vin: 'VIN', id: 'ID', po: 'PO', mpi: 'MPI' };
const LINE_ITEMS = new Set(['fee', 'labor', 'part', 'subcontract', 'tire']);
// Nouns that take no article ("Add labor", "Record vehicle mileage").
const MASS = new Set(['labor', 'mileage', 'inventory', 'pricing', 'availability', 'activity', 'data']);
// Verbs whose object reads better with an article ("Get an order", not "Get order").
const ARTICLE_VERBS = new Set(['get', 'create', 'update', 'delete', 'remove', 'add', 'assign', 'move', 'send', 'record']);

const words = (snake: string): string => snake.split('_').map(w => ACRONYMS[w] ?? w).join(' ');
const article = (phrase: string): string => {
  const last = phrase.split(' ').pop() ?? '';
  if (MASS.has(last) || (last.endsWith('s') && !last.endsWith('ss'))) return phrase;
  return `${/^[aeio]|^u(?!s)/i.test(phrase) ? 'an' : 'a'} ${phrase}`;
};
const capital = (s: string): string => s.charAt(0).toUpperCase() + s.slice(1);

/** A human-readable title for a tool ("add_labor_to_service" -> "Add labor to a service"). */
export function toolTitle(name: string): string {
  if (TITLES[name]) return TITLES[name];
  let m = /^(add|update|remove)_(canned_service|service)_([a-z]+)$/.exec(name);
  if (m && LINE_ITEMS.has(m[3])) {
    const [, verb, parent, item] = m;
    const link = verb === 'add' ? 'to' : verb === 'remove' ? 'from' : 'on';
    return `${capital(verb)} ${article(item)} ${link} ${article(words(parent))}`;
  }
  m = /^(\w+?)_(.+)_(to|from|for)_(.+)$/.exec(name);
  if (m) return `${capital(m[1])} ${article(words(m[2]))} ${m[3]} ${article(words(m[4]))}`;
  m = /^report_(.+)$/.exec(name);
  if (m) return `${capital(words(m[1]))} report`;
  const [verb, ...rest] = name.split('_');
  if (!rest.length) return capital(verb);
  const object = words(rest.join('_'));
  return `${capital(verb)} ${ARTICLE_VERBS.has(verb) ? article(object) : object}`;
}
