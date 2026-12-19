import { approvalRequired } from '../approval.js';
import type { Tool } from '../types/tools.js';
import { shopmonkeyRequestWithMeta } from '../client.js';
import {
  buildRequest, coverageSummary, findRoute, LIVE_NOTES, needsConfirmation, neverReason, routeAccess, searchRoutes,
  type RouteInput, type RouteSpec,
} from '../catalog/index.js';
import type { ToolHandlerMap, ToolResponse } from '../types/tools.js';
import { filterIgnored, whereOf, whereProblems } from '../where-guard.js';
import { noteFilterRefusal } from '../tool-stats.js';

// Every route in Shopmonkey's published API reference is reachable through
// these tools: two to discover routes, one to read, one to write. The catalog
// they work from is generated from shopmonkey.dev (scripts/generate-api-catalog.mjs),
// and each request is checked against the documented parameters and body fields
// before it is sent — Shopmonkey itself accepts unknown fields and ignores them.

const ok = (value: unknown): ToolResponse => ({ content: [{ type: 'text', text: JSON.stringify(value) }] });
const fail = (text: string): ToolResponse => ({ content: [{ type: 'text', text: `Error: ${text}` }], isError: true });

function summary(route: RouteSpec) {
  return {
    routeId: route.id, method: route.method, path: `/v3${route.path}`, title: route.title, access: routeAccess(route),
    ...(route.source === 'webapp' ? { source: 'webapp (used by the Shopmonkey web app, not published on shopmonkey.dev)' } : {}),
    ...(route.source === 'webapp-census' ? {
      source: 'webapp-census (found in the Shopmonkey web app code; query and body are not published and pass through as given; every write needs confirm)',
      area: route.area,
      ...(route.live ? { live: route.live.verdict } : {}),
    } : {}),
  };
}

const asRecord = (v: unknown): Record<string, unknown> | undefined =>
  v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : undefined;

/**
 * With SHOPMONKEY_COMPANY_ID or SHOPMONKEY_LOCATION_ID set, names the other company or location a record (or a
 * line embedded in it) belongs to. A record with no companyId/locationId field is not judged.
 */
function foreignScope(value: unknown, depth = 0): string | undefined {
  const company = process.env.SHOPMONKEY_COMPANY_ID || undefined;
  const location = process.env.SHOPMONKEY_LOCATION_ID || undefined;
  const r = asRecord(value);
  if ((!company && !location) || !r) return undefined;
  if (company && typeof r.companyId === 'string' && r.companyId !== company) return `company ${r.companyId}`;
  if (location && typeof r.locationId === 'string' && r.locationId !== location) return `location ${r.locationId}`;
  if (depth > 0) return undefined;
  for (const nested of Object.values(r)) {
    for (const child of Array.isArray(nested) ? nested : [nested]) {
      const found = foreignScope(child, depth + 1);
      if (found) return found;
    }
  }
  return undefined;
}

export interface ExecuteOptions extends RouteInput {
  /** Must be true for deletions, money and customer messages (see needsConfirmation). */
  confirm?: unknown;
  /** false skips the where checks of a read (a filter on a field the records do not return). Writes are always checked. */
  verifyFilter?: unknown;
  /** Set by create_part_return, which has already looked for a return on the same line. */
  returnChecked?: true;
}

/**
 * A part return made through execute_api_write is checked like create_part_return: the order screen holds one return
 * per part or tire line. On 2026-12-15 a second session made a second return for RO 5795 this way, hours after
 * create_part_return made the first (USD 108.41 each), because the raw route skipped that check.
 */
async function existingReturn(body: unknown): Promise<string | undefined> {
  const b = asRecord(body);
  if (!b) return undefined;
  for (const key of ['partId', 'tireId'] as const) {
    const id = b[key];
    if (typeof id !== 'string' || !id) continue;
    const { data } = await shopmonkeyRequestWithMeta<unknown>('POST', '/part_return/search', { where: { [key]: { in: [id] } }, limit: 5 });
    const hit = Array.isArray(data) ? data.find(r => asRecord(r)?.[key] === id) as Record<string, unknown> | undefined : undefined;
    if (hit) return `${key === 'partId' ? 'part' : 'tire'} line ${id} already has return ${String(hit.id)} (${String(hit.returnType)}, ${String(hit.status)}): change it with update_part_return, or remove it with delete_part_return first. Nothing was sent.`;
  }
  return undefined;
}

/** Sends one validated request for a catalog route and returns the provider's answer. */
// Reads whose success can carry no data, by the published reference or as seen live: the answer itself is "yes" or
// "no match", so an empty success is returned with its meaning instead of failing as an incomplete read.
const EMPTY_READ_ANSWERS: Record<string, string> = {
  'GET /vehicle/vin/:vin': 'success with no data: Shopmonkey accepted the VIN (its validator answers success alone)',
  'GET /vehicle/license_plate/:region/:plate': 'success with no data: Shopmonkey accepted the plate (its validator answers success alone)',
  'POST /inventory_part/sku_exists': 'success with no data: Shopmonkey reports no inventory part, active or soft-deleted, with this SKU',
  'POST /inventory_tire/sku_exists': 'success with no data: Shopmonkey reports no inventory tire, active or soft-deleted, with this SKU',
};

export async function executeRoute(route: RouteSpec, input: ExecuteOptions): Promise<ToolResponse> {
  const built = buildRequest(route, input);
  if (!built.ok) return fail(`request does not match the documented ${route.method} /v3${route.path}:\n- ${built.errors.join('\n- ')}`);
  const pathParams = (input.pathParams && typeof input.pathParams === 'object' ? input.pathParams : {}) as Record<string, unknown>;
  if (needsConfirmation(route, pathParams, input.body) && input.confirm !== true) {
    return approvalRequired(`${route.method} /v3${built.path} deletes data, moves money or messages a customer. Confirm with the owner, then repeat the call with confirm: true.`);
  }
  const read = routeAccess(route) === 'read';
  // Shopmonkey drops a filter it does not understand and answers with every record: check the where before sending
  // (always for writes, where a dropped filter would change every record) and the rows after (reads).
  const where = whereOf(input.query, input.body);
  const checkFilter = where !== undefined && (!read || input.verifyFilter !== false);
  if (checkFilter) {
    const problems = whereProblems(where, route.id);
    if (problems.length) {
      noteFilterRefusal();
      return fail(`the where filter would not be applied as written, so nothing was sent:\n- ${problems.join('\n- ')}${read ? '\nIf a field is filterable but not returned on the records, repeat with verifyFilter: false.' : ''}`);
    }
  }
  if (route.id === 'POST /part_return' && input.returnChecked !== true) {
    const dup = await existingReturn(input.body);
    if (dup) return fail(dup);
  }
  const { data, meta } = await shopmonkeyRequestWithMeta<unknown>(
    route.method, built.path, built.body, Object.keys(built.query).length ? built.query : undefined,
    { allowEmptyData: !read, emptyReadIsAnswer: Object.hasOwn(EMPTY_READ_ANSWERS, route.id) },
  );
  const request = { method: route.method, path: `/v3${built.path}`, query: built.query };
  if (!read) {
    // The change already happened at Shopmonkey: never hide that, only flag a record outside the scope.
    const foreign = foreignScope(data);
    return ok({
      route: summary(route), request, executed: true, data: data ?? null, ...(meta ? { meta } : {}),
      ...(foreign ? { scopeWarning: `the written record belongs to ${foreign}, outside the configured scope` } : {}),
    });
  }
  if (Array.isArray(data)) {
    const ignored = checkFilter ? filterIgnored(where, data) : undefined;
    if (ignored) {
      noteFilterRefusal();
      return fail(`${ignored} The answer is withheld rather than shown as a match. Use only these filters: equals, not, in, notIn, lt, lte, gt, gte, contains, startsWith, endsWith (mode "insensitive" for any case), AND, OR, NOT${read ? ', or repeat with verifyFilter: false if the field is filterable but not returned' : ''}.`);
    }
    const kept = data.filter(row => !foreignScope(row));
    const withheld = data.length - kept.length;
    return ok({
      route: summary(route), request, data: kept, ...(meta ? { meta } : {}),
      ...(withheld ? { scope: { withheldRows: withheld, reason: 'rows from another company or location are not shown' } } : {}),
    });
  }
  const foreign = foreignScope(data);
  if (foreign) return fail(`Shopmonkey returned a record from ${foreign}, outside the configured SHOPMONKEY_COMPANY_ID / SHOPMONKEY_LOCATION_ID scope; it is not shown.`);
  const meaning = (data === null || data === undefined) && Object.hasOwn(EMPTY_READ_ANSWERS, route.id) && EMPTY_READ_ANSWERS[route.id];
  return ok({ route: summary(route), request, data: data ?? null, ...(meta ? { meta } : {}), ...(meaning ? { meaning } : {}) });
}

const routeRefProperties = {
  routeId: { type: 'string', description: 'Catalog route id: "<METHOD> <path>", e.g. "GET /order/:id". From search_api_routes.' },
  method: { type: 'string', enum: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'], description: 'With path, instead of routeId' },
  path: { type: 'string', description: 'Documented path template, e.g. /order/:orderId/service (the /v3 prefix is optional)' },
} as const;

const requestProperties = {
  pathParams: { type: 'object', description: 'Values for the :placeholders in the path, e.g. {"orderId": "..."}', additionalProperties: { type: ['string', 'number'] } },
  query: { type: 'object', description: 'Documented query-string parameters. Objects are sent as JSON: where {"status": "..."}, orderby {"createdDate": "desc"} (Shopmonkey refuses text such as "createdDate desc").' },
  body: { type: ['object', 'array'], description: 'JSON body. Only fields documented for the route are accepted; see get_api_route.' },
} as const;

export const definitions: Tool[] = [
  {
    name: 'search_api_routes',
    description:
      'Find any documented Shopmonkey API route (all 390 published endpoints: orders, services and line items, inspections, ' +
      'parts and inventory, purchase orders, time clock, messages, payments, settings...). Filter by words, resource, method ' +
      'or access (read/write). Returns route ids to pass to get_api_route, get_api_data or execute_api_write.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        text: { type: 'string', description: 'Words to match in the title, path or description, e.g. "labor service"' },
        resource: { type: 'string', description: 'Docs resource page, e.g. order, inspection, inventory_part, timesheet' },
        method: { type: 'string', enum: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'] },
        access: { type: 'string', enum: ['read', 'write'] },
        includeWebApp: { type: 'boolean', description: 'Also list the routes the Shopmonkey web app itself uses that shopmonkey.dev does not publish (about 680: settings, reports, accounting, marketing, purchasing, integrations, HQ...). Their query and body pass through unchecked and every web-app write needs confirm: true' },
        limit: { type: 'integer', minimum: 1, maximum: 400, description: 'Default 50' },
        skip: { type: 'integer', minimum: 0, description: 'Default 0' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'get_api_route',
    description: 'Full documented contract of one Shopmonkey API route: path parameters, query parameters, body fields with types, required flags and allowed values.',
    inputSchema: { type: 'object' as const, properties: { ...routeRefProperties }, additionalProperties: false },
  },
  {
    name: 'get_api_data',
    description:
      'Call any read-only documented Shopmonkey API route (every GET, plus the POST search and lookup routes) and return the ' +
      'provider response with credential fields removed, retaining its paging meta. Use search_api_routes to find the route. ' +
      'A where filter may use only equals, not, in, notIn, lt, lte, gt, gte, contains, startsWith, endsWith (add mode: ' +
      '"insensitive" for any case), AND, OR, NOT: Shopmonkey silently drops anything else, and a misspelled field, and ' +
      'returns every record, so such a filter is refused, and an answer whose rows do not match the filter is withheld.',
    inputSchema: { type: 'object' as const, properties: {
      ...routeRefProperties, ...requestProperties,
      verifyFilter: { type: 'boolean', description: 'false skips the where checks, for a filter on a field the records do not return (default true)' },
    }, additionalProperties: false },
  },
  {
    name: 'execute_api_write',
    description:
      'Call any documented Shopmonkey API route that changes data (POST, PUT, PATCH, DELETE). The request is checked against ' +
      'the documented path parameters, query parameters and top-level body fields before it is sent, and is never retried ' +
      'automatically when the outcome is uncertain. Deletions, payments and customer messages also need confirm: true. ' +
      'Changes live shop data.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        ...routeRefProperties,
        ...requestProperties,
        confirm: { type: 'boolean', description: 'true after the owner approved a deletion, payment or customer message' },
      },
      additionalProperties: false,
    },
  },
];

function resolve(args: Record<string, unknown>): RouteSpec | ToolResponse {
  const hasId = typeof args.routeId === 'string' && args.routeId.trim() !== '';
  if (args.routeId !== undefined && !hasId) return fail('routeId must be a non-empty route id such as "GET /order"; or give method and path without it');
  if (!hasId && (args.method === undefined || args.path === undefined)) {
    return fail('give routeId, or method and path');
  }
  const never = neverReason(args);
  if (never) return fail(`${args.routeId ?? `${String(args.method)} ${String(args.path)}`} is never called by an agent: ${never}. Do it in the Shopmonkey app.`);
  const route = findRoute(args);
  if (!route) return fail(`no documented Shopmonkey route matches ${args.routeId ?? `${String(args.method)} ${String(args.path)}`}; use search_api_routes`);
  return route;
}

const isRoute = (v: RouteSpec | ToolResponse): v is RouteSpec => 'path' in v;

export const handlers: ToolHandlerMap = {
  async search_api_routes(args) {
    const limit = args.limit === undefined ? 50 : Number(args.limit);
    const skip = args.skip === undefined ? 0 : Number(args.skip);
    if (!Number.isInteger(limit) || limit < 1 || limit > 400) return fail('limit must be an integer from 1 to 400');
    if (!Number.isInteger(skip) || skip < 0) return fail('skip must be a non-negative integer');
    const found = searchRoutes({
      text: args.text === undefined ? undefined : String(args.text),
      resource: args.resource === undefined ? undefined : String(args.resource),
      method: args.method === undefined ? undefined : String(args.method),
      access: args.access === 'read' || args.access === 'write' ? args.access : undefined,
      includeWebApp: args.includeWebApp === true,
    });
    return ok({ catalog: coverageSummary(), total: found.length, skip, routes: found.slice(skip, skip + limit).map(summary) });
  },

  async get_api_route(args) {
    const route = resolve(args);
    if (!isRoute(route)) return route;
    return ok({
      ...summary(route),
      description: route.description,
      resource: route.resource,
      pathParams: route.pathParams,
      query: route.query,
      body: route.body ?? null,
      ...(LIVE_NOTES[route.id] ? { liveNote: LIVE_NOTES[route.id] } : {}),
      ...(route.source === 'webapp-census' ? {
        certainty: route.certainty,
        ...(route.bodySeen ? { bodySeen: route.bodySeen } : {}),
        ...(route.gate ? { ownerYes: route.gate } : {}),
        ...(route.live ? { live: route.live } : {}),
      } : {}),
      callWith: routeAccess(route) === 'read' ? 'get_api_data' : 'execute_api_write',
    });
  },

  async get_api_data(args) {
    const route = resolve(args);
    if (!isRoute(route)) return route;
    if (routeAccess(route) !== 'read') return fail(`${route.id} changes data; use execute_api_write`);
    return executeRoute(route, args);
  },

  async execute_api_write(args) {
    const route = resolve(args);
    if (!isRoute(route)) return route;
    if (routeAccess(route) !== 'write') return fail(`${route.id} only reads; use get_api_data`);
    return executeRoute(route, args);
  },
};
