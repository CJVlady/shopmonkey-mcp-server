import { ROUTES } from './routes.generated.js';
import type { FieldSpec, HttpMethod, RouteSpec } from './types.js';

export { ROUTES };
export type { FieldSpec, HttpMethod, RouteSpec };

const byId = new Map(ROUTES.map(r => [r.id, r]));
const byMethodPath = new Map(ROUTES.map(r => [`${r.method} ${r.path}`, r]));

/** POST routes that only read: searches and lookups. Every other non-GET route is a write. */
const READ_ONLY_POST = /\/(search|sku_exists|compatible_options)$/;

export type Access = 'read' | 'write';

export function routeAccess(route: Pick<RouteSpec, 'method' | 'path'>): Access {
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

const NOTIFY_FLAGS = ['sendConfirmation', 'sendReminder', 'sendRescheduleConfirmation', 'useSMS', 'useEmail'];

/**
 * Writes that need an explicit `confirm: true`: deletions, money (payments, refunds, payment settings,
 * statements), anything that reaches a customer (messages, appointment notifications) and webhook registrations,
 * which send shop events to an outside URL. Everything else is already gated by MCP_ENABLE_WRITES.
 */
export function needsConfirmation(route: RouteSpec, pathParams: Record<string, unknown> = {}, body?: unknown): boolean {
  if (routeAccess(route) === 'read') return false;
  if (isDestructive(route, pathParams)) return true;
  if (/^\/(integration\/payment|payment_type_config|payment_term|message|statement|webhook)(\/|$)/.test(route.path)) return true;
  if (/^\/appointment(\/|$)/.test(route.path)) {
    const items = Array.isArray(body) ? body : [body];
    return items.some(item => isPlainObject(item) && NOTIFY_FLAGS.some(flag => item[flag] === true));
  }
  return false;
}

/** DELETE, and the PATCH `/:action` soft-delete routes when the action is `delete`. */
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
  if (typeof ref.routeId === 'string' && ref.routeId) return byId.get(ref.routeId);
  if (typeof ref.method !== 'string' || typeof ref.path !== 'string') return undefined;
  const method = ref.method.toUpperCase();
  const template = normalizePath(ref.path);
  const exact = byMethodPath.get(`${method} ${template}`);
  if (exact) return exact;
  // Accept differently named placeholders (/order/:orderId vs /order/:id).
  const shape = template.replace(/:[A-Za-z_]+/g, ':');
  return ROUTES.find(r => r.method === method && r.path.replace(/:[A-Za-z_]+/g, ':') === shape);
}

/**
 * Finds the documented route a concrete request path belongs to (/order/abc/delete -> PATCH /order/:id/:action).
 * Literal segments must match; a placeholder matches any one segment. The most literal match wins.
 */
export function matchRoute(method: string, concretePath: string): RouteSpec | undefined {
  const segments = normalizePath(concretePath).split('/');
  let best: { route: RouteSpec; literals: number } | undefined;
  for (const route of ROUTES) {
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

export interface RouteQuery {
  text?: string;
  resource?: string;
  method?: string;
  access?: Access;
}

export function searchRoutes(q: RouteQuery): RouteSpec[] {
  const words = (q.text ?? '').toLowerCase().split(/\s+/).filter(Boolean);
  return ROUTES.filter(r => {
    if (q.resource && r.resource !== q.resource) return false;
    if (q.method && r.method !== q.method.toUpperCase()) return false;
    if (q.access && routeAccess(r) !== q.access) return false;
    if (!words.length) return true;
    const hay = `${r.id} ${r.method} ${r.path} ${r.title} ${r.description ?? ''} ${r.resource}`.toLowerCase();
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
  | { ok: true; route: RouteSpec; path: string; query: Record<string, string>; body?: Record<string, unknown> | unknown[] }
  | { ok: false; errors: string[] };

const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === 'object' && !Array.isArray(v);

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
  const query: Record<string, string> = {};
  if (!isPlainObject(queryArgs)) {
    errors.push('query must be an object');
  } else {
    const allowed = new Map(route.query.map(q => [q.name, q]));
    for (const [key, value] of Object.entries(queryArgs)) {
      const spec = allowed.get(key);
      if (!spec) {
        errors.push(`query parameter "${key}" is not documented for this route${allowed.size ? ` (allowed: ${[...allowed.keys()].join(', ')})` : ''}`);
        continue;
      }
      if (value === undefined || value === null) continue;
      const text = typeof value === 'object' ? JSON.stringify(value) : scalarString(value);
      if (text === undefined) { errors.push(`query parameter "${key}" has an unsupported value`); continue; }
      if (spec.enum && !spec.enum.map(String).includes(text)) {
        errors.push(`query parameter "${key}" must be one of: ${spec.enum.join(', ')}`);
        continue;
      }
      query[key] = text;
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
      body = input.body as Record<string, unknown> | unknown[];
    }
  } else if (route.body) {
    const fields = route.body.fields;
    const union = new Set(fields.map(f => f.name)).size !== fields.length;
    const required = union ? [] : fields.filter(f => f.required).map(f => f.name);
    if (required.length) errors.push(`body is required (required fields: ${required.join(', ')})`);
  }

  return errors.length ? { ok: false, errors } : { ok: true, route, path, query, body };
}
