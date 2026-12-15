// list_customer_deferred_services is placed here (not customers.ts) because it surfaces
// service-level data (recommended work not yet performed) and fits the services context.
import type { Tool } from '@modelcontextprotocol/sdk/types.js';
import { shopmonkeyRequest, shopmonkeyRequestWithMeta, sanitizePathParam, getDefaultLocationId } from '../client.js';
import type { Service, ResponseMeta, CannedService, CannedServiceFee, CannedServiceLabor, CannedServicePart, CannedServiceSubcontract, CannedServiceTire, DeferredService } from '../types/shopmonkey.js';
import type { ToolHandlerMap } from '../types/tools.js';
import { findRoute } from '../catalog/index.js';
import { fieldSchema } from './route-tools.js';
import { failedPage } from './read-page.js';
import { pickFields } from '../types/tools.js';

export const definitions: Tool[] = [
  // ── Existing tools ────────────────────────────────────────────────────────
  {
    name: 'list_services',
    description: 'List services for one order. Each call reads the current nested collection and applies skip and limit locally in ordinal and ID order. Recheck IDs if the order changes.',
    inputSchema: {
      type: 'object' as const,
      additionalProperties: false,
      properties: {
        orderId: { type: 'string', description: 'The work order ID to list services for' },
        limit: { type: 'integer', minimum: 1, description: 'Maximum number of results to return (default: 25)' },
        skip: { type: 'integer', minimum: 0, description: 'Number of records to skip for pagination (default: 0)' },
      },
      required: ['orderId'],
    },
  },
  {
    name: 'add_service_to_order',
    description: 'Add a service to a work order. Pass fromCannedServiceId to copy an existing canned service template (its labor, parts, fees) onto the order in one call, or pass name/note/pricing to create a custom one-off service instead.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        orderId: { type: 'string', description: 'The work order ID to add the service to' },
        fromCannedServiceId: { type: 'string', description: 'ID of a canned service template to copy onto the order (labor/parts/fees included)' },
        name: { type: 'string', description: 'Service name (required if fromCannedServiceId is not given)' },
        note: { type: 'string', description: 'Additional notes for the service' },
        pricing: { type: 'string', enum: ['FixedPrice', 'LineItem'], description: 'Pricing model for a custom service' },
      },
      required: ['orderId'],
      additionalProperties: false,
    },
  },
  {
    name: 'list_canned_services',
    description: 'List pre-built canned service templates from Shopmonkey. These are reusable service templates that can be added to work orders.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        locationId: { type: 'string', description: 'Filter by location ID. Defaults to SHOPMONKEY_LOCATION_ID env var if set.' },
        limit: { type: 'number', description: 'Maximum number of results to return (default: 25)' },
        skip: { type: 'number', description: 'Number of records to skip for pagination (default: 0)' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'get_canned_service',
    description: 'Get detailed information about a single canned service template by its ID.',
    inputSchema: { type: 'object' as const, properties: { id: { type: 'string', description: 'The canned service ID' } }, required: ['id'], additionalProperties: false },
  },

  // ── Task 12: Canned service CRUD ──────────────────────────────────────────
  {
    name: 'create_canned_service',
    description: 'Create a new canned service template in Shopmonkey. Canned services are reusable service bundles that can be added to work orders.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        name: { type: 'string', description: 'Name of the canned service (e.g., "Full Synthetic Oil Change")' },
        description: { type: 'string', description: 'Description of the service' },
        pricing: { type: 'string', enum: ['FixedPrice', 'LineItem'], description: 'Pricing model: FixedPrice uses fixedPriceCents; LineItem sums its line items' },
        fixedPriceCents: { type: 'number', description: 'Fixed price in integer cents (e.g., $59.99 = 5999). Only applicable when pricing is FixedPrice.' },
        bookable: { type: 'boolean', description: 'Whether customers can book this service online' },
        recommended: { type: 'boolean', description: 'Whether to show this as a recommended service' },
        lumpSum: { type: 'boolean', description: 'Whether to display as a single lump-sum price on the work order' },
        express: { type: 'boolean', description: 'Whether this is an express service' },
        locationId: { type: 'string', description: 'Location ID to associate the service with. Defaults to SHOPMONKEY_LOCATION_ID env var if set.' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'update_canned_service',
    description: 'Update an existing canned service template by ID.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        id: { type: 'string', description: 'The canned service ID to update' },
        name: { type: 'string', description: 'Updated name' },
        description: { type: 'string', description: 'Updated description' },
        pricing: { type: 'string', enum: ['FixedPrice', 'LineItem'], description: 'Pricing model: FixedPrice or LineItem' },
        fixedPriceCents: { type: 'number', description: 'Updated fixed price in integer cents' },
        bookable: { type: 'boolean', description: 'Whether customers can book this service online' },
        recommended: { type: 'boolean', description: 'Whether to show as recommended' },
        lumpSum: { type: 'boolean', description: 'Whether to display as a lump-sum price' },
        express: { type: 'boolean', description: 'Whether this is an express service' },
      },
      required: ['id'],
      additionalProperties: false,
    },
  },
  {
    name: 'delete_canned_service',
    description: 'Soft-delete a canned service template by ID (documented PATCH /canned_service/:id/delete; restorable with PATCH .../undelete via execute_api_write).',
    inputSchema: {
      type: 'object' as const,
      properties: {
        id: { type: 'string', description: 'The canned service ID to delete' },
      },
      required: ['id'],
      additionalProperties: false,
    },
  },

  // ── Line-item removal (add/update tools are generated from the catalog below) ──
  // Fee line items
  {
    name: 'remove_canned_service_fee',
    description: 'Remove a fee line item from a canned service template.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        cannedServiceId: { type: 'string', description: 'The canned service ID' },
        itemId: { type: 'string', description: 'The fee line item ID to remove' },
      },
      required: ['cannedServiceId', 'itemId'],
      additionalProperties: false,
    },
  },
  // Labor line items
  {
    name: 'remove_canned_service_labor',
    description: 'Remove a labor line item from a canned service template.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        cannedServiceId: { type: 'string', description: 'The canned service ID' },
        itemId: { type: 'string', description: 'The labor line item ID to remove' },
      },
      required: ['cannedServiceId', 'itemId'],
      additionalProperties: false,
    },
  },
  // Part line items
  {
    name: 'remove_canned_service_part',
    description: 'Remove a part line item from a canned service template.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        cannedServiceId: { type: 'string', description: 'The canned service ID' },
        itemId: { type: 'string', description: 'The part line item ID to remove' },
      },
      required: ['cannedServiceId', 'itemId'],
      additionalProperties: false,
    },
  },
  // Subcontract line items
  {
    name: 'remove_canned_service_subcontract',
    description: 'Remove a subcontract line item from a canned service template.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        cannedServiceId: { type: 'string', description: 'The canned service ID' },
        itemId: { type: 'string', description: 'The subcontract line item ID to remove' },
      },
      required: ['cannedServiceId', 'itemId'],
      additionalProperties: false,
    },
  },
  // Tire line items
  {
    name: 'remove_canned_service_tire',
    description: 'Remove a tire line item from a canned service template.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        cannedServiceId: { type: 'string', description: 'The canned service ID' },
        itemId: { type: 'string', description: 'The tire line item ID to remove' },
      },
      required: ['cannedServiceId', 'itemId'],
      additionalProperties: false,
    },
  },

  // ── Task 14: Deferred services ────────────────────────────────────────────
  {
    name: 'list_customer_deferred_services',
    description: 'List deferred services (recommended-but-not-yet-performed work) for a customer. Useful for revenue-opportunity surfacing in chat.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        customerId: { type: 'string', description: 'The customer ID to list deferred services for' },
        limit: { type: 'number', description: 'Maximum number of results to return (default: 25)' },
        skip: { type: 'number', description: 'Number of records to skip for pagination (default: 0)' },
      },
      required: ['customerId'],
      additionalProperties: false,
    },
  },
];

const CANNED_FIELDS = ['name', 'description', 'pricing', 'fixedPriceCents', 'bookable', 'recommended', 'lumpSum', 'express', 'locationId'];
const CANNED_UPDATE_FIELDS = ['name', 'description', 'pricing', 'fixedPriceCents', 'bookable', 'recommended', 'lumpSum', 'express'];
// Shopmonkey's line-item schemas differ per type. A single shared allowlist sent
// field names that Labor and Part do not have; the API ignores unknown body keys,
// applies its defaults and still returns 200, so hours and prices were silently
// dropped on write and corrections silently no-opped. Reported against a live
// account in issue #1 by audioedgeaz, where a 46-hour estimate worth roughly
// nineteen thousand dollars persisted as about two thousand.
// Line-item fields come from the published contract of each canned-service line route, so a field the API
// does not document is never sent (Shopmonkey accepts it, ignores it and answers 200).
const LINE_KINDS = ['fee', 'labor', 'part', 'subcontract', 'tire'] as const;
type LineKind = typeof LINE_KINDS[number];
const lineRoute = (kind: LineKind, op: 'add' | 'update') =>
  findRoute({ routeId: op === 'add' ? `POST /canned_service/:id/${kind}` : `PUT /canned_service/:id/${kind}/:itemId` })!;
const LINE_FIELDS = Object.fromEntries(LINE_KINDS.map(k => [k, lineRoute(k, 'add').body!.fields.map(f => f.name)])) as Record<LineKind, string[]>;
/** Refuses a field the route does not document instead of dropping it: a silent drop is a $0 line that reports success. */
function undocumentedLineFields(args: Record<string, unknown>, allowed: string[]) {
  const unknown = Object.keys(args).filter(k => k !== 'cannedServiceId' && k !== 'itemId' && !allowed.includes(k));
  return unknown.length
    ? { content: [{ type: 'text', text: `Error: ${unknown.join(', ')} ${unknown.length > 1 ? 'are' : 'is'} not documented for this line item (allowed: ${allowed.join(', ')})` }], isError: true }
    : undefined;
}
const LINE_UPDATE_FIELDS = Object.fromEntries(LINE_KINDS.map(k => [k, lineRoute(k, 'update').body!.fields.map(f => f.name)])) as Record<LineKind, string[]>;

function applyDefaultLocation(params: Record<string, string>): void {
  if (!params.locationId) {
    const defaultId = getDefaultLocationId();
    if (defaultId) params.locationId = defaultId;
  }
}

const ADD_SERVICE_FIELDS = ['fromCannedServiceId', 'name', 'note', 'pricing'];

// GET /order/:orderId/service documents an array with no paging parameters.
// https://shopmonkey.dev/resources/order (Get Services). Passing skip/limit
// upstream can return the same entire collection for every requested page.
function fullServiceArray(meta: ResponseMeta | undefined, count: number): boolean {
  if (meta === undefined) return true;
  if (!meta || typeof meta !== 'object' || Array.isArray(meta)) return false;
  if (failedPage(meta)) return false;
  for (const key of ['hasMore', 'has_more']) {
    if (key in meta && meta[key] !== false) return false;
  }
  for (const key of ['total', 'totalCount']) {
    if (key in meta && meta[key] !== count) return false;
  }
  for (const key of ['skip', 'offset']) {
    if (key in meta && meta[key] !== 0) return false;
  }
  if ('limit' in meta) {
    const limit = meta.limit;
    if (typeof limit !== 'number' || !Number.isSafeInteger(limit) || limit <= 0 || limit < count) return false;
    if (meta.total !== count && meta.totalCount !== count && meta.hasMore !== false && meta.has_more !== false) return false;
  }
  return !meta.nextCursor && !meta.nextPage && !meta.next;
}

function isIdentifier(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.trim() === value;
}

function validServiceLinks(rows: Service[], orderId: string): boolean {
  const location = getDefaultLocationId() ?? rows[0]?.locationId;
  const company = rows[0]?.companyId;
  const seen = new Set<string>();
  function validRow(row: Record<string, unknown>, kind: string): boolean {
    if (!row || !isIdentifier(row.id) || !isIdentifier(location) || !isIdentifier(company)
        || row.orderId !== orderId || row.locationId !== location || row.companyId !== company
        || ('limitedView' in row && row.limitedView !== false)
        || ('deleted' in row && row.deleted !== false) || row.deletedDate) return false;
    const key = kind + ':' + row.id;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  }
  // Examine every row before slicing. A conflict outside a requested window
  // also invalidates a later empty page. Omitted child fields stay omitted.
  return rows.every(service => {
    if (!validRow(service, 'service')) return false;
    if (service.ordinal != null && !Number.isFinite(service.ordinal)) return false;
    for (const kind of ['labors', 'parts', 'tires', 'fees', 'subcontracts']) {
      if (!(kind in service)) continue;
      const lines = service[kind];
      if (!Array.isArray(lines) || lines.some(line => !validRow(line, kind) || line.serviceId !== service.id)) return false;
    }
    return true;
  });
}

export async function readOrderServices(orderId: string): Promise<Service[] | undefined> {
  if (!isIdentifier(orderId) || orderId === '.' || orderId === '..') return undefined;
  const { data, meta } = await shopmonkeyRequestWithMeta<Service[]>('GET', `/order/${sanitizePathParam(orderId)}/service`);
  return Array.isArray(data) && fullServiceArray(meta, data.length) && validServiceLinks(data, orderId)
    ? data : undefined;
}

function byServicePosition(a: Service, b: Service): number {
  const first = typeof a.ordinal === 'number' ? a.ordinal : Infinity;
  const second = typeof b.ordinal === 'number' ? b.ordinal : Infinity;
  if (first !== second) return first < second ? -1 : 1;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

export const handlers: ToolHandlerMap = {
  // ── Existing handlers ─────────────────────────────────────────────────────
  async list_services(args) {
    if (Object.keys(args).some(key => !['orderId', 'skip', 'limit'].includes(key))) {
      return { content: [{ type: 'text', text: 'Error: list_services accepts only orderId, skip and limit' }], isError: true };
    }
    const { orderId, skip = 0, limit = 25 } = args;
    if (!isIdentifier(orderId) || orderId === '.' || orderId === '..') {
      return { content: [{ type: 'text', text: 'Error: orderId is required' }], isError: true };
    }
    if (typeof skip !== 'number' || !Number.isSafeInteger(skip) || skip < 0 ||
        typeof limit !== 'number' || !Number.isSafeInteger(limit) || limit < 1 || !Number.isSafeInteger(skip + limit)) {
      return { content: [{ type: 'text', text: 'Error: use integer skip >= 0 and limit >= 1' }], isError: true };
    }
    const data = await readOrderServices(orderId);
    if (!data) {
      return { content: [{ type: 'text', text: 'Error: incomplete or inconsistent service data. Verify order, location and service IDs in Shopmonkey.' }], isError: true };
    }
    const page = data.sort(byServicePosition).slice(skip, skip + limit);
    return { content: [{ type: 'text', text: JSON.stringify(page, null, 2) }] };
  },

  async add_service_to_order(args) {
    if (!args.orderId) return { content: [{ type: 'text', text: 'Error: orderId is required' }], isError: true };
    if (!args.fromCannedServiceId && !args.name) {
      return { content: [{ type: 'text', text: 'Error: provide either fromCannedServiceId or name' }], isError: true };
    }

    const body = pickFields(args, ADD_SERVICE_FIELDS);
    const data = await shopmonkeyRequest<Service[]>(
      'POST',
      `/order/${sanitizePathParam(String(args.orderId))}/service`,
      [body] as unknown as Record<string, unknown>
    );
    return { content: [{ type: 'text', text: JSON.stringify(data, null, 2) }] };
  },

  async list_canned_services(args) {
    const params: Record<string, string> = {};
    if (args.locationId !== undefined) params.locationId = String(args.locationId);
    if (args.limit !== undefined) params.limit = String(args.limit);
    if (args.skip !== undefined) params.skip = String(args.skip);
    applyDefaultLocation(params);

    const data = await shopmonkeyRequest<CannedService[]>('GET', '/canned_service', undefined, params);
    return { content: [{ type: 'text', text: JSON.stringify(data, null, 2) }] };
  },

  async get_canned_service(args) {
    if (!args.id) return { content: [{ type: 'text', text: 'Error: id is required' }], isError: true };
    const data = await shopmonkeyRequest<CannedService>('GET', `/canned_service/${sanitizePathParam(String(args.id))}`);
    return { content: [{ type: 'text', text: JSON.stringify(data, null, 2) }] };
  },

  // ── Task 12: Canned service CRUD ──────────────────────────────────────────
  async create_canned_service(args) {
    if (!args.name) return { content: [{ type: 'text', text: 'Error: name is required' }], isError: true };
    const body = pickFields(args, CANNED_FIELDS) as Record<string, unknown>;
    if (!body.locationId) {
      const defaultId = getDefaultLocationId();
      if (defaultId) body.locationId = defaultId;
    }
    const data = await shopmonkeyRequest<CannedService>('POST', '/canned_service', body);
    return { content: [{ type: 'text', text: JSON.stringify(data, null, 2) }] };
  },

  async update_canned_service(args) {
    if (!args.id) return { content: [{ type: 'text', text: 'Error: id is required' }], isError: true };
    const body = pickFields(args, CANNED_UPDATE_FIELDS);
    const data = await shopmonkeyRequest<CannedService>('PUT', `/canned_service/${sanitizePathParam(String(args.id))}`, body);
    return { content: [{ type: 'text', text: JSON.stringify(data, null, 2) }] };
  },

  async delete_canned_service(args) {
    if (!args.id) return { content: [{ type: 'text', text: 'Error: id is required' }], isError: true };
    await shopmonkeyRequestWithMeta<unknown>('PATCH', `/canned_service/${sanitizePathParam(String(args.id))}/delete`, {}, undefined, { allowEmptyData: true });
    return { content: [{ type: 'text', text: `Canned service ${String(args.id)} deleted (soft delete; it can be restored)` }] };
  },

  // ── Task 13: Line-item handlers ───────────────────────────────────────────
  // Fee
  async add_canned_service_fee(args) {
    if (!args.cannedServiceId) return { content: [{ type: 'text', text: 'Error: cannedServiceId is required' }], isError: true };
    const unknown = undocumentedLineFields(args, LINE_FIELDS.fee);
    if (unknown) return unknown;
    const body = pickFields(args, LINE_FIELDS.fee);
    const data = await shopmonkeyRequest<CannedServiceFee>('POST', `/canned_service/${sanitizePathParam(String(args.cannedServiceId))}/fee`, body);
    return { content: [{ type: 'text', text: JSON.stringify(data, null, 2) }] };
  },

  async update_canned_service_fee(args) {
    if (!args.cannedServiceId) return { content: [{ type: 'text', text: 'Error: cannedServiceId is required' }], isError: true };
    if (!args.itemId) return { content: [{ type: 'text', text: 'Error: itemId is required' }], isError: true };
    const unknown = undocumentedLineFields(args, LINE_UPDATE_FIELDS.fee);
    if (unknown) return unknown;
    const body = pickFields(args, LINE_UPDATE_FIELDS.fee);
    const data = await shopmonkeyRequest<CannedServiceFee>('PUT', `/canned_service/${sanitizePathParam(String(args.cannedServiceId))}/fee/${sanitizePathParam(String(args.itemId))}`, body);
    return { content: [{ type: 'text', text: JSON.stringify(data, null, 2) }] };
  },

  async remove_canned_service_fee(args) {
    if (!args.cannedServiceId) return { content: [{ type: 'text', text: 'Error: cannedServiceId is required' }], isError: true };
    if (!args.itemId) return { content: [{ type: 'text', text: 'Error: itemId is required' }], isError: true };
    await shopmonkeyRequest<void>('DELETE', `/canned_service/${sanitizePathParam(String(args.cannedServiceId))}/fee/${sanitizePathParam(String(args.itemId))}`);
    return { content: [{ type: 'text', text: `Fee ${String(args.itemId)} removed from canned service ${String(args.cannedServiceId)}` }] };
  },

  // Labor
  async add_canned_service_labor(args) {
    if (!args.cannedServiceId) return { content: [{ type: 'text', text: 'Error: cannedServiceId is required' }], isError: true };
    const unknown = undocumentedLineFields(args, LINE_FIELDS.labor);
    if (unknown) return unknown;
    const body = pickFields(args, LINE_FIELDS.labor);
    const data = await shopmonkeyRequest<CannedServiceLabor>('POST', `/canned_service/${sanitizePathParam(String(args.cannedServiceId))}/labor`, body);
    return { content: [{ type: 'text', text: JSON.stringify(data, null, 2) }] };
  },

  async update_canned_service_labor(args) {
    if (!args.cannedServiceId) return { content: [{ type: 'text', text: 'Error: cannedServiceId is required' }], isError: true };
    if (!args.itemId) return { content: [{ type: 'text', text: 'Error: itemId is required' }], isError: true };
    const unknown = undocumentedLineFields(args, LINE_UPDATE_FIELDS.labor);
    if (unknown) return unknown;
    const body = pickFields(args, LINE_UPDATE_FIELDS.labor);
    const data = await shopmonkeyRequest<CannedServiceLabor>('PUT', `/canned_service/${sanitizePathParam(String(args.cannedServiceId))}/labor/${sanitizePathParam(String(args.itemId))}`, body);
    return { content: [{ type: 'text', text: JSON.stringify(data, null, 2) }] };
  },

  async remove_canned_service_labor(args) {
    if (!args.cannedServiceId) return { content: [{ type: 'text', text: 'Error: cannedServiceId is required' }], isError: true };
    if (!args.itemId) return { content: [{ type: 'text', text: 'Error: itemId is required' }], isError: true };
    await shopmonkeyRequest<void>('DELETE', `/canned_service/${sanitizePathParam(String(args.cannedServiceId))}/labor/${sanitizePathParam(String(args.itemId))}`);
    return { content: [{ type: 'text', text: `Labor ${String(args.itemId)} removed from canned service ${String(args.cannedServiceId)}` }] };
  },

  // Part
  async add_canned_service_part(args) {
    if (!args.cannedServiceId) return { content: [{ type: 'text', text: 'Error: cannedServiceId is required' }], isError: true };
    const unknown = undocumentedLineFields(args, LINE_FIELDS.part);
    if (unknown) return unknown;
    const body = pickFields(args, LINE_FIELDS.part);
    const data = await shopmonkeyRequest<CannedServicePart>('POST', `/canned_service/${sanitizePathParam(String(args.cannedServiceId))}/part`, body);
    return { content: [{ type: 'text', text: JSON.stringify(data, null, 2) }] };
  },

  async update_canned_service_part(args) {
    if (!args.cannedServiceId) return { content: [{ type: 'text', text: 'Error: cannedServiceId is required' }], isError: true };
    if (!args.itemId) return { content: [{ type: 'text', text: 'Error: itemId is required' }], isError: true };
    const unknown = undocumentedLineFields(args, LINE_UPDATE_FIELDS.part);
    if (unknown) return unknown;
    const body = pickFields(args, LINE_UPDATE_FIELDS.part);
    const data = await shopmonkeyRequest<CannedServicePart>('PUT', `/canned_service/${sanitizePathParam(String(args.cannedServiceId))}/part/${sanitizePathParam(String(args.itemId))}`, body);
    return { content: [{ type: 'text', text: JSON.stringify(data, null, 2) }] };
  },

  async remove_canned_service_part(args) {
    if (!args.cannedServiceId) return { content: [{ type: 'text', text: 'Error: cannedServiceId is required' }], isError: true };
    if (!args.itemId) return { content: [{ type: 'text', text: 'Error: itemId is required' }], isError: true };
    await shopmonkeyRequest<void>('DELETE', `/canned_service/${sanitizePathParam(String(args.cannedServiceId))}/part/${sanitizePathParam(String(args.itemId))}`);
    return { content: [{ type: 'text', text: `Part ${String(args.itemId)} removed from canned service ${String(args.cannedServiceId)}` }] };
  },

  // Subcontract
  async add_canned_service_subcontract(args) {
    if (!args.cannedServiceId) return { content: [{ type: 'text', text: 'Error: cannedServiceId is required' }], isError: true };
    const unknown = undocumentedLineFields(args, LINE_FIELDS.subcontract);
    if (unknown) return unknown;
    const body = pickFields(args, LINE_FIELDS.subcontract);
    const data = await shopmonkeyRequest<CannedServiceSubcontract>('POST', `/canned_service/${sanitizePathParam(String(args.cannedServiceId))}/subcontract`, body);
    return { content: [{ type: 'text', text: JSON.stringify(data, null, 2) }] };
  },

  async update_canned_service_subcontract(args) {
    if (!args.cannedServiceId) return { content: [{ type: 'text', text: 'Error: cannedServiceId is required' }], isError: true };
    if (!args.itemId) return { content: [{ type: 'text', text: 'Error: itemId is required' }], isError: true };
    const unknown = undocumentedLineFields(args, LINE_UPDATE_FIELDS.subcontract);
    if (unknown) return unknown;
    const body = pickFields(args, LINE_UPDATE_FIELDS.subcontract);
    const data = await shopmonkeyRequest<CannedServiceSubcontract>('PUT', `/canned_service/${sanitizePathParam(String(args.cannedServiceId))}/subcontract/${sanitizePathParam(String(args.itemId))}`, body);
    return { content: [{ type: 'text', text: JSON.stringify(data, null, 2) }] };
  },

  async remove_canned_service_subcontract(args) {
    if (!args.cannedServiceId) return { content: [{ type: 'text', text: 'Error: cannedServiceId is required' }], isError: true };
    if (!args.itemId) return { content: [{ type: 'text', text: 'Error: itemId is required' }], isError: true };
    await shopmonkeyRequest<void>('DELETE', `/canned_service/${sanitizePathParam(String(args.cannedServiceId))}/subcontract/${sanitizePathParam(String(args.itemId))}`);
    return { content: [{ type: 'text', text: `Subcontract ${String(args.itemId)} removed from canned service ${String(args.cannedServiceId)}` }] };
  },

  // Tire
  async add_canned_service_tire(args) {
    if (!args.cannedServiceId) return { content: [{ type: 'text', text: 'Error: cannedServiceId is required' }], isError: true };
    const unknown = undocumentedLineFields(args, LINE_FIELDS.tire);
    if (unknown) return unknown;
    const body = pickFields(args, LINE_FIELDS.tire);
    const data = await shopmonkeyRequest<CannedServiceTire>('POST', `/canned_service/${sanitizePathParam(String(args.cannedServiceId))}/tire`, body);
    return { content: [{ type: 'text', text: JSON.stringify(data, null, 2) }] };
  },

  async update_canned_service_tire(args) {
    if (!args.cannedServiceId) return { content: [{ type: 'text', text: 'Error: cannedServiceId is required' }], isError: true };
    if (!args.itemId) return { content: [{ type: 'text', text: 'Error: itemId is required' }], isError: true };
    const unknown = undocumentedLineFields(args, LINE_UPDATE_FIELDS.tire);
    if (unknown) return unknown;
    const body = pickFields(args, LINE_UPDATE_FIELDS.tire);
    const data = await shopmonkeyRequest<CannedServiceTire>('PUT', `/canned_service/${sanitizePathParam(String(args.cannedServiceId))}/tire/${sanitizePathParam(String(args.itemId))}`, body);
    return { content: [{ type: 'text', text: JSON.stringify(data, null, 2) }] };
  },

  async remove_canned_service_tire(args) {
    if (!args.cannedServiceId) return { content: [{ type: 'text', text: 'Error: cannedServiceId is required' }], isError: true };
    if (!args.itemId) return { content: [{ type: 'text', text: 'Error: itemId is required' }], isError: true };
    await shopmonkeyRequest<void>('DELETE', `/canned_service/${sanitizePathParam(String(args.cannedServiceId))}/tire/${sanitizePathParam(String(args.itemId))}`);
    return { content: [{ type: 'text', text: `Tire ${String(args.itemId)} removed from canned service ${String(args.cannedServiceId)}` }] };
  },

  // ── Task 14: Deferred services ────────────────────────────────────────────
  async list_customer_deferred_services(args) {
    if (!args.customerId) return { content: [{ type: 'text', text: 'Error: customerId is required' }], isError: true };
    const params: Record<string, string> = {};
    if (args.limit !== undefined) params.limit = String(args.limit);
    if (args.skip !== undefined) params.skip = String(args.skip);
    const data = await shopmonkeyRequest<DeferredService[]>('GET', `/customer/${sanitizePathParam(String(args.customerId))}/deferred_service`, undefined, params);
    return { content: [{ type: 'text', text: JSON.stringify(data, null, 2) }] };
  },
};

// add_/update_canned_service_<kind>: schemas come from the documented line routes.
for (const op of ['add', 'update'] as const) {
  for (const kind of LINE_KINDS) {
    const route = lineRoute(kind, op);
    const properties: Record<string, object> = {
      cannedServiceId: { type: 'string', description: 'The canned service ID' },
      ...(op === 'update' ? { itemId: { type: 'string', description: `The ${kind} line item ID` } } : {}),
    };
    for (const field of route.body!.fields) properties[field.name] = fieldSchema(field);
    const required = ['cannedServiceId', ...(op === 'update' ? ['itemId'] : []), ...route.body!.fields.filter(f => f.required).map(f => f.name)];
    definitions.push({
      name: `${op}_canned_service_${kind}`,
      description: `${op === 'add' ? 'Add a' : 'Update a'} ${kind} line item ${op === 'add' ? 'to' : 'on'} a canned service template (documented ${route.method} /v3${route.path}). Fields outside that contract are refused.`,
      inputSchema: { type: 'object', properties, required, additionalProperties: false },
    });
  }
}
