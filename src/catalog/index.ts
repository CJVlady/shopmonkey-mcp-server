import { ROUTES } from './routes.generated.js';
import { WEBAPP_ROUTES } from './webapp-routes.js';
import { WEBAPP_CENSUS, WEBAPP_CENSUS_BUILD, WEBAPP_NEVER } from './webapp-census.generated.js';
import type { FieldSpec, HttpMethod, RouteSpec } from './types.js';

export { ROUTES, WEBAPP_ROUTES, WEBAPP_CENSUS, WEBAPP_CENSUS_BUILD, WEBAPP_NEVER };
export type { FieldSpec, HttpMethod, RouteSpec };

/**
 * Documented routes first, then the curated web-app routes, then the rest of the web app's routes from the census;
 * a documented route always wins a lookup, and a curated one wins over its census twin.
 */
const ALL_ROUTES: RouteSpec[] = [...ROUTES, ...WEBAPP_ROUTES, ...WEBAPP_CENSUS];
const byId = new Map([...ALL_ROUTES].reverse().map(r => [r.id, r]));
const byMethodPath = new Map([...ALL_ROUTES].reverse().map(r => [`${r.method} ${r.path}`, r]));

/** POST routes that only read: searches and lookups. Every other non-GET route is a write. */
const READ_ONLY_POST = /\/(search|sku_exists|compatible_options)$/;

export type Access = 'read' | 'write';

export function routeAccess(route: Pick<RouteSpec, 'method' | 'path' | 'access'>): Access {
  if (route.access) return route.access;
  return route.method === 'GET' || (route.method === 'POST' && READ_ONLY_POST.test(route.path)) ? 'read' : 'write';
}

/**
 * True when a concrete request only reads, so a failed attempt may be retried. Decided by the documented route
 * the request matches (POST /tax_config/order/search is a write to the order "search", not a search); a request
 * that matches no documented route is a read only when it is a GET.
 */
export function isSafeReadRequest(method: string, concretePath: string): boolean {
  const route = matchRoute(method, concretePath);
  return route ? routeAccess(route) === 'read' : method.toUpperCase() === 'GET';
}

/**
 * Writes that need an explicit `confirm: true`: deletions, money (payments, refunds, payment settings,
 * statements), anything that can reach a customer (messages, appointments) and webhook registrations,
 * which send shop events to an outside URL. Everything else is already gated by MCP_ENABLE_WRITES.
 */
export function needsConfirmation(route: RouteSpec, pathParams: Record<string, unknown> = {}, body?: unknown): boolean {
  if (routeAccess(route) === 'read') return false;
  // Web-app writes found by the census: their contract is read from the app's code, not published.
  if (route.source === 'webapp-census') return true;
  if (isDestructive(route, pathParams) || softDeletes(body)) return true;
  // Appointment writes can text or email the customer, and whether Shopmonkey notifies by default when the
  // flags are left out is not documented, so every appointment create and change is confirmed.
  // A staff-only internal note (POST /message/internal) never reaches the customer.
  if (route.path === '/message/internal') return false;
  // Users and roles decide who can see and do what in the shop: an owner's call.
  return /^\/(integration\/payment|payment_type_config|payment_term|message|statement|webhook|appointment|user|role)(\/|$)/.test(route.path);
}

/** Documented routes an agent must never call (credentials). */
const DOCUMENTED_NEVER: Record<string, string> = {
  'POST /user/password': "sets a user's password: credentials stay with that person",
};

/** Every route an agent must never call, with the reason: the published ones first, then the web app's. */
export function neverRoutes(): Record<string, string> {
  return { ...DOCUMENTED_NEVER, ...WEBAPP_NEVER };
}

/**
 * The reason an agent must never call this route (API keys, sign-in, MFA, billing, payout and card-reader setup,
 * third-party credentials, the customer portal...), or undefined. Such calls are refused before anything is sent.
 */
export function neverReason(ref: { routeId?: unknown; method?: unknown; path?: unknown }): string | undefined {
  // The same order as findRoute: a non-empty routeId first, else method and path.
  let id: string | undefined;
  if (typeof ref.routeId === 'string' && ref.routeId.trim()) id = ref.routeId.trim();
  else if (typeof ref.method === 'string' && typeof ref.path === 'string') id = `${ref.method.toUpperCase()} ${normalizePath(ref.path)}`;
  if (!id) return undefined;
  const direct = DOCUMENTED_NEVER[id] ?? WEBAPP_NEVER[id];
  if (direct) return direct;
  const shape = (s: string) => s.replace(/:[A-Za-z0-9_]+\??/g, ':');
  const wanted = shape(id);
  const hit = Object.entries({ ...DOCUMENTED_NEVER, ...WEBAPP_NEVER }).find(([k]) => shape(k) === wanted);
  return hit?.[1];
}

/** DELETE, and the PATCH `/:action` soft-delete routes when the action is `delete`. */
/**
 * A write whose body sets `deleted: true` (PUT /order/:id, PUT /vehicle/:id, PUT /customer/:id...) removes the record
 * from the app like a DELETE does, so it needs the owner's yes too. Shopmonkey documents `deleted` on most record
 * updates; a body that leaves it out or sets it false is an ordinary update.
 */
export function softDeletes(body: unknown): boolean {
  const rows = Array.isArray(body) ? body : [body];
  return rows.some(b => b !== null && typeof b === 'object' && (b as Record<string, unknown>).deleted === true);
}

/**
 * True when a named tool for this route needs a confirm argument: the route deletes, moves money or messages a customer
 * by itself, or its documented body has a `deleted` field that can soft-delete the record.
 */
export function routeMayNeedConfirm(route: RouteSpec): boolean {
  if (needsConfirmation(route, { action: 'delete' }, { sendConfirmation: true })) return true;
  return route.method !== 'GET' && routeAccess(route) === 'write' && route.body?.fields.some(f => f.name === 'deleted') === true;
}

export function isDestructive(route: RouteSpec, pathParams: Record<string, unknown> = {}): boolean {
  if (route.method === 'DELETE') return true;
  return route.method === 'PATCH' && route.path.endsWith('/:action') && pathParams.action === 'delete';
}

function normalizePath(path: string): string {
  const trimmed = path.trim().replace(/^https?:\/\/[^/]+/i, '').replace(/^\/v3(?=\/)/, '').replace(/\/+$/, '');
  return trimmed.startsWith('/') ? trimmed : `/${trimmed}`;
}

/** Finds a route by catalog id, or by method plus the documented path template (with or without /v3). */
export function findRoute(ref: { routeId?: unknown; method?: unknown; path?: unknown }): RouteSpec | undefined {
  if (typeof ref.routeId === 'string' && ref.routeId.trim()) return byId.get(ref.routeId.trim());
  if (typeof ref.method !== 'string' || typeof ref.path !== 'string') return undefined;
  const method = ref.method.toUpperCase();
  const template = normalizePath(ref.path);
  const exact = byMethodPath.get(`${method} ${template}`);
  if (exact) return exact;
  // Accept differently named placeholders (/order/:orderId vs /order/:id).
  const shape = template.replace(/:[A-Za-z_]+/g, ':');
  return ALL_ROUTES.find(r => r.method === method && r.path.replace(/:[A-Za-z_]+/g, ':') === shape);
}

/**
 * Finds the documented route a concrete request path belongs to (/order/abc/delete -> PATCH /order/:id/:action).
 * Literal segments must match; a placeholder matches any one segment. The most literal match wins.
 */
export function matchRoute(method: string, concretePath: string): RouteSpec | undefined {
  const segments = normalizePath(concretePath).split('/');
  let best: { route: RouteSpec; literals: number } | undefined;
  for (const route of ALL_ROUTES) {
    if (route.method !== method.toUpperCase()) continue;
    const template = route.path.split('/');
    const optionalTail = template.length === segments.length + 1 && /^:[A-Za-z_]+\?$/.test(template[template.length - 1]);
    if (template.length !== segments.length && !optionalTail) continue;
    let literals = 0;
    let fits = true;
    for (let i = 0; i < segments.length && fits; i++) {
      if (template[i].startsWith(':')) fits = segments[i].length > 0;
      else if (template[i] === segments[i]) literals++;
      else fits = false;
    }
    if (fits && (!best || literals > best.literals)) best = { route, literals };
  }
  return best?.route;
}

/**
 * Facts verified against the live API on 2026-12-14 (docs/LIVE-ACCEPTANCE.md) that the published reference does
 * not state. They are shown by get_api_route and in the matching workflow tools' descriptions.
 */
const VEHICLE_GROUP = 'vehicleGroup takes LightDuty for cars and light trucks (verified live; the reference lists no values).';
export const LIVE_NOTES: Record<string, string> = {
  'GET /vehicle/years/:region/:vehicleGroup': VEHICLE_GROUP,
  'GET /vehicle/makes/:region/:vehicleGroup/:year': VEHICLE_GROUP,
  'GET /vehicle/models/:region/:vehicleGroup/:year/:makeId': VEHICLE_GROUP,
  'GET /vehicle/submodels/:region/:vehicleGroup/:year/:makeId/:modelId': VEHICLE_GROUP,
  'GET /vehicle/:region/:vehicleGroup/:year/:makeId/:modelId/:submodelId?': VEHICLE_GROUP,
  'POST /integration/payment/manual/charge':
    'Body (verified live): orderId, amountCents, paymentType, recordedDate, note and provider: "Manual" (required although unpublished). Remove a test payment with DELETE /integration/payment/manual/:id.',
  'POST /timesheet/clock_in': 'The new time entry comes back as data.current; use data.current.id for clock_out and delete.',
  'POST /timesheet/search': 'Filters take operators: where.orderId.equals, where.inProgress.equals, where.technicianId.in (a list).',
  'POST /order/:id/authorization': 'The answer holds data.authorization and the updated data.order.',
  'GET /purchase_order/cart/order': 'provider is a list; give it as an array, sent as repeated keys.',
  'GET /role/:id': 'Built-in roles from GET /role answer 404 here; company roles read normally.',
  'GET /message_template/:id': 'Answered 404 "Resource not found" for every template id from GET /message_template in the NWM account; read templates from the list.',
  'POST /part_return/search':
    'where values take operators (checked live 2026-12-15): {"status":{"in":["Ready","Returned"]}} and {"partId":{"in":[...]}} work; a bare value such as {"status":"Returned"} answers 500. meta carries total and the cents totals totalNotReturned, totalReturned, totalRefunded.',
  'GET /workflow/core_charge':
    'Fails at Shopmonkey on the NWM account (checked 2026-12-15): unfiltered it times out (504), and every filter is refused with ORM-c8f935 "Unsupported filter key" (ids, id, status, orderId, partId, vendorId, referenceId, createdDate, amountCents, workflowStatusId, locationId, companyId). Use GET /workflow/part for parts on the board and POST /part_return/search for core returns.',
};

export interface RouteQuery {
  text?: string;
  resource?: string;
  method?: string;
  access?: Access;
  /** Also list the web app's own routes (curated and census). */
  includeWebApp?: boolean;
}

export function searchRoutes(q: RouteQuery): RouteSpec[] {
  const words = (q.text ?? '').toLowerCase().split(/\s+/).filter(Boolean);
  return (q.includeWebApp ? ALL_ROUTES : ROUTES).filter(r => {
    if (q.resource && r.resource !== q.resource) return false;
    if (q.method && r.method !== q.method.toUpperCase()) return false;
    if (q.access && routeAccess(r) !== q.access) return false;
    if (!words.length) return true;
    const hay = `${r.id} ${r.method} ${r.path} ${r.title} ${r.description ?? ''} ${r.resource} ${r.area ?? ''}`.toLowerCase();
    return words.every(w => hay.includes(w));
  });
}

export function coverageSummary() {
  const read = ROUTES.filter(r => routeAccess(r) === 'read').length;
  return { routes: ROUTES.length, read, write: ROUTES.length - read, resources: new Set(ROUTES.map(r => r.resource)).size };
}

// ── Request building and validation ─────────────────────────────────────────

export interface RouteInput {
  pathParams?: unknown;
  query?: unknown;
  body?: unknown;
}

export type BuiltRequest =
  | { ok: true; route: RouteSpec; path: string; query: Record<string, string | string[]>; body?: Record<string, unknown> | unknown[] }
  | { ok: false; errors: string[] };

const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === 'object' && !Array.isArray(v);

/** {services: {labors: true}} under "include" -> {"include[services][labors]": "true"}; {} -> {include: "null"}. */
function bracketQuery(prefix: string, value: Record<string, unknown>): Record<string, string> | undefined {
  const out: Record<string, string> = {};
  const walk = (path: string, v: Record<string, unknown>, depth: number): boolean => {
    if (depth > 6) return false;
    const entries = Object.entries(v);
    if (!entries.length) { out[path] = 'null'; return true; }
    for (const [k, inner] of entries) {
      if (!/^[A-Za-z0-9_]+$/.test(k)) return false;
      const key = `${path}[${k}]`;
      if (isPlainObject(inner)) { if (!walk(key, inner, depth + 1)) return false; }
      else if (typeof inner === 'boolean' || typeof inner === 'number' || typeof inner === 'string') out[key] = String(inner);
      else return false;
    }
    return true;
  };
  return walk(prefix, value, 0) ? out : undefined;
}

function typeError(field: FieldSpec, value: unknown, where: string): string | undefined {
  const label = `${where} "${field.name}"`;
  switch (field.type) {
    case 'string':
      if (typeof value !== 'string') return `${label} must be a string`;
      break;
    case 'integer':
      if (typeof value !== 'number' || !Number.isInteger(value)) return `${label} must be an integer`;
      break;
    case 'number':
      if (typeof value !== 'number' || !Number.isFinite(value)) return `${label} must be a number`;
      break;
    case 'boolean':
      if (typeof value !== 'boolean') return `${label} must be true or false`;
      break;
    case 'array':
      if (!Array.isArray(value)) return `${label} must be an array`;
      break;
    case 'object':
      if (!isPlainObject(value)) return `${label} must be an object`;
      break;
    default:
      break;
  }
  if (field.enum && value !== null && !field.enum.includes(value as string | number)) {
    return `${label} must be one of: ${field.enum.join(', ')}`;
  }
  return undefined;
}

function validateObject(value: unknown, fields: FieldSpec[], where: string, enforceRequired: boolean): string[] {
  if (!isPlainObject(value)) return [`${where} must be a JSON object`];
  const errors: string[] = [];
  const known = new Map(fields.map(f => [f.name, f]));
  for (const key of Object.keys(value)) {
    if (!known.has(key)) errors.push(`${where} field "${key}" is not documented for this route (allowed: ${[...known.keys()].join(', ')})`);
  }
  for (const field of known.values()) {
    const v = value[field.name];
    if (v === undefined) {
      if (enforceRequired && field.required) errors.push(`${where} field "${field.name}" is required`);
      continue;
    }
    if (v === null) continue;
    const err = typeError(field, v, `${where} field`);
    if (err) errors.push(err);
  }
  return errors;
}

/** A path segment value must stay one segment: no traversal, no control characters. */
function badSegment(value: string): boolean {
  return value.length === 0 || value.length > 256 || value === '.' || value === '..' || /[\u0000-\u001f\u007f]/.test(value);
}

function scalarString(v: unknown): string | undefined {
  if (typeof v === 'string') return v;
  if (typeof v === 'number' && Number.isFinite(v)) return String(v);
  if (typeof v === 'boolean') return String(v);
  return undefined;
}

export function buildRequest(route: RouteSpec, input: RouteInput): BuiltRequest {
  const errors: string[] = [];

  // Path parameters
  const pathArgs = input.pathParams ?? {};
  if (!isPlainObject(pathArgs)) return { ok: false, errors: ['pathParams must be an object'] };
  const documented = new Map(route.pathParams.map(p => [p.name, p]));
  for (const key of Object.keys(pathArgs)) {
    if (!documented.has(key)) errors.push(`path parameter "${key}" is not part of ${route.path}`);
  }
  let path = route.path;
  for (const param of route.pathParams) {
    const raw = scalarString(pathArgs[param.name]);
    // A trailing `:name?` segment is optional in the docs (GET /vehicle/.../:submodelId?).
    const optional = route.path.includes(`:${param.name}?`);
    if (raw === undefined && optional) {
      path = path.replace(new RegExp(`/:${param.name}\\?`), '');
      continue;
    }
    if (raw === undefined || badSegment(raw)) {
      errors.push(`path parameter "${param.name}" is required (${param.description ?? 'string'})`);
      continue;
    }
    if (param.enum && !param.enum.includes(raw)) {
      errors.push(`path parameter "${param.name}" must be one of: ${param.enum.join(', ')}`);
      continue;
    }
    path = path.replace(new RegExp(`:${param.name}\\??(?=/|$)`), encodeURIComponent(raw));
  }

  // Query string
  const queryArgs = input.query ?? {};
  const query: Record<string, string | string[]> = {};
  if (!isPlainObject(queryArgs)) {
    errors.push('query must be an object');
  } else {
    const allowed = new Map(route.query.map(q => [q.name, q]));
    // Census routes publish no query parameters: any plainly named key is passed through.
    const open = route.source === 'webapp-census';
    for (const [key, value] of Object.entries(queryArgs)) {
      const spec = allowed.get(key) ?? (open && /^[A-Za-z0-9_.]{1,64}$/.test(key) ? { name: key, type: 'any', required: false } : undefined);
      if (!spec) {
        errors.push(`query parameter "${key}" is not documented for this route${allowed.size ? ` (allowed: ${[...allowed.keys()].join(', ')})` : ''}`);
        continue;
      }
      if (value === undefined || value === null) continue;
      // `include` and `columns` go out in bracket form, as the Shopmonkey web app sends them
      // (include[services][labors]=true; an empty object is include=null): the API refuses them as JSON
      // ("querystring/include must be object", live 2026-12-15).
      if ((key === 'include' || key === 'columns') && isPlainObject(value)) {
        const flat = bracketQuery(key, value);
        if (!flat) { errors.push(`query parameter "${key}" has an unsupported value`); continue; }
        Object.assign(query, flat);
        continue;
      }
      // A list goes out as repeated keys (verified live: provider=PartsTech&provider=Nexpart); objects such as
      // `where` go out as JSON.
      const texts = Array.isArray(value)
        ? value.map(v => (v !== null && typeof v === 'object' ? JSON.stringify(v) : scalarString(v)))
        : [typeof value === 'object' ? JSON.stringify(value) : scalarString(value)];
      if (texts.some(t => t === undefined)) { errors.push(`query parameter "${key}" has an unsupported value`); continue; }
      if (spec.enum && texts.some(t => !spec.enum!.map(String).includes(t as string))) {
        errors.push(`query parameter "${key}" must be one of: ${spec.enum.join(', ')}`);
        continue;
      }
      query[key] = Array.isArray(value) ? texts as string[] : texts[0] as string;
    }
    for (const spec of route.query) {
      if (spec.required && query[spec.name] === undefined) errors.push(`query parameter "${spec.name}" is required`);
    }
  }

  // Body
  let body: Record<string, unknown> | unknown[] | undefined;
  if (input.body !== undefined && input.body !== null) {
    if (!route.body) {
      errors.push(`${route.method} ${route.path} takes no request body`);
    } else if (!isPlainObject(input.body) && !Array.isArray(input.body)) {
      errors.push('body must be a JSON object or array');
    } else {
      const fields = route.body.fields;
      // A repeated field name means the docs flattened a union of shapes: check names and types, not presence.
      const union = new Set(fields.map(f => f.name)).size !== fields.length;
      if (fields.length) {
        const items = Array.isArray(input.body) ? input.body : [input.body];
        if (Array.isArray(input.body) && !union) errors.push('body must be a JSON object for this route');
        else items.forEach((item, i) => errors.push(...validateObject(item, fields, items.length > 1 ? `body[${i}]` : 'body', !union)));
      }
      // Web-app routes: no empty change and no nulls (their contract is read from the app, not published).
      if (route.source === 'webapp' && isPlainObject(input.body)) {
        const entries = Object.entries(input.body);
        if (!entries.length) errors.push('body must name at least one field to change');
        for (const [k, v] of entries) if (v === null) errors.push(`body field "${k}" cannot be null on this route`);
      }
      body = input.body as Record<string, unknown> | unknown[];
    }
  } else if (route.body) {
    const fields = route.body.fields;
    const union = new Set(fields.map(f => f.name)).size !== fields.length;
    const required = union ? [] : fields.filter(f => f.required).map(f => f.name);
    if (required.length) errors.push(`body is required (required fields: ${required.join(', ')})`);
    // Shopmonkey refuses a search or lookup POST sent with no body ("body must be object"); an empty filter means "all".
    else if (routeAccess(route) === 'read') body = {};
  }

  return errors.length ? { ok: false, errors } : { ok: true, route, path, query, body };
}
