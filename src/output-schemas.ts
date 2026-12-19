// Typed outputs (MCP outputSchema + structuredContent) for the read tools whose answer is a JSON object this server
// builds itself. Each schema describes only what the tool's own code always sets; Shopmonkey's records inside stay
// open objects, because Shopmonkey adds fields without notice. Tools that answer with a bare list (list_orders,
// list_labels, list_users...) keep a text answer only: structuredContent must be an object, and changing their text
// would break existing callers.
import { AjvJsonSchemaValidator } from '@modelcontextprotocol/server/validators/ajv';
import * as routeTools from './tools/route-tools.js';
import * as scopedApi from './tools/scoped-api.js';
import { findRoute, routeAccess } from './catalog/index.js';

type Schema = { type: 'object'; properties: Record<string, object>; required?: string[]; [key: string]: unknown };

const record = { type: 'object', description: 'A Shopmonkey record as Shopmonkey returned it' } as const;
const nullableInt = { type: ['integer', 'null'] } as const;

/** get_api_data and every named read route: the route, the request sent, and Shopmonkey's data. */
const ROUTE_READ: Schema = {
  type: 'object',
  properties: {
    route: {
      type: 'object',
      properties: { routeId: { type: 'string' }, method: { type: 'string' }, path: { type: 'string' }, title: { type: 'string' }, access: { type: 'string', enum: ['read', 'write'] } },
      required: ['routeId', 'method', 'path', 'access'],
    },
    request: { type: 'object', properties: { method: { type: 'string' }, path: { type: 'string' }, query: { type: 'object' } }, required: ['method', 'path'] },
    data: { description: 'Shopmonkey\'s answer: a record, a list of records, or null' },
    meta: { description: 'Paging from Shopmonkey: total, hasMore' },
    meaning: { type: 'string', description: 'What an empty answer means on this route' },
    scope: { type: 'object', properties: { withheldRows: { type: 'integer' }, reason: { type: 'string' } } },
  },
  required: ['route', 'request', 'data'],
};

/** get_<record> tools of the scope-checked set (get_purchase_order, get_vendor, get_inspection...). */
const SCOPED_DETAIL: Schema = {
  type: 'object',
  properties: {
    record: { ...record, properties: { id: { type: 'string' } }, required: ['id'] },
    scope: { type: 'object', properties: { companyId: { type: 'string' }, locationId: { type: ['string', 'null'] } }, required: ['companyId'] },
    embeddedCoverage: { type: 'string' },
  },
  required: ['record', 'scope'],
};

/** list_<records> tools of the scope-checked set: one page of rows, with paging. */
const SCOPED_LIST: Schema = {
  type: 'object',
  properties: {
    rows: { type: 'array', items: { ...record, properties: { id: { type: 'string' } }, required: ['id'] } },
    scope: { type: 'object', description: 'The where filter sent: companyId, locationId and the parent' },
    requested: { type: 'object', properties: { limit: { type: 'integer' }, skip: { type: 'integer' } }, required: ['limit', 'skip'] },
    nextSkip: { type: 'integer', description: 'skip for the next page' },
    coverage: { type: 'string' },
    total: nullableInt,
    hasMore: { type: ['boolean', 'null'] },
    emptyPageObserved: { type: 'boolean' },
    shopmonkeyBuiltInRows: { type: 'integer', description: 'Shopmonkey\'s stock records in the page (roles)' },
  },
  required: ['rows', 'scope', 'requested', 'nextSkip', 'coverage'],
};

/** get_order, get_customer, get_vehicle: the record itself. */
const RECORD: Schema = { type: 'object', properties: { id: { type: 'string' } }, description: 'A Shopmonkey record as Shopmonkey returned it' };

const BY_TOOL: Record<string, Schema> = {
  get_order: RECORD,
  get_customer: RECORD,
  get_vehicle: RECORD,
  search_customers: {
    type: 'object',
    properties: {
      query: { type: ['string', 'null'] }, filtering: { type: 'string' },
      matched: { type: 'integer' }, returned: { type: 'integer' }, scanned: { type: 'integer' },
      truncated: { type: 'boolean' }, coverage: { type: 'string' },
      results: { type: 'array', items: { type: 'object' } },
    },
    required: ['filtering', 'matched', 'results'],
  },
  get_write_journal: {
    type: 'object',
    properties: {
      journal: { type: 'object', properties: { durable: { type: 'boolean' }, rows: { type: 'integer' }, retentionDays: { type: 'integer' } }, required: ['durable'] },
      matched: { type: 'integer' }, returned: { type: 'integer' },
      rows: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            at: { type: 'string' }, atCT: { type: 'string' }, tool: { type: 'string' }, outcome: { type: 'string' },
            subject: { type: ['string', 'null'] }, client: { type: ['string', 'null'] },
          },
          required: ['at', 'atCT', 'tool', 'outcome'],
        },
      },
    },
    required: ['journal', 'matched', 'returned', 'rows'],
  },
  search_api_routes: {
    type: 'object',
    properties: {
      catalog: { type: 'object' }, total: { type: 'integer' }, skip: { type: 'integer' },
      routes: { type: 'array', items: { type: 'object', properties: { routeId: { type: 'string' }, access: { type: 'string' } }, required: ['routeId'] } },
    },
    required: ['total', 'skip', 'routes'],
  },
  get_api_route: {
    type: 'object',
    properties: {
      routeId: { type: 'string' }, method: { type: 'string' }, path: { type: 'string' }, title: { type: 'string' },
      access: { type: 'string', enum: ['read', 'write'] }, description: { type: ['string', 'null'] },
      pathParams: { type: 'array' }, query: { type: 'array' }, body: {},
      callWith: { type: 'string', enum: ['get_api_data', 'execute_api_write'] },
    },
    required: ['routeId', 'method', 'path', 'access', 'callWith'],
  },
  server_status: {
    type: 'object',
    properties: {
      server: { type: 'string' }, version: { type: 'string' }, commit: { type: ['string', 'null'] },
      startedAt: { type: 'string' }, uptimeSeconds: { type: 'number' },
      catalog: { type: 'object' }, writesEnabled: { type: 'boolean' }, scopeConfigured: { type: 'boolean' },
      toolProfile: { type: 'string' }, apiKeyConfigured: { type: 'boolean' },
      journal: { type: 'object' }, originGuard: { type: 'object' }, shopmonkey: { type: 'object' }, toolCalls: { type: 'object' },
    },
    required: ['version', 'catalog', 'writesEnabled', 'shopmonkey'],
  },
};

const BINARY_TOOLS = new Set(['get_order_pdf']);

function build(): Map<string, Schema> {
  const out = new Map<string, Schema>(Object.entries(BY_TOOL));
  out.set('get_api_data', ROUTE_READ);
  for (const [name, routeId] of routeTools.NAMED_ROUTES) {
    const route = findRoute({ routeId });
    // get_order_pdf answers with up to 10 MiB of base64: a second copy as structuredContent would double it.
    if (route && routeAccess(route) === 'read' && !BINARY_TOOLS.has(name)) out.set(name, ROUTE_READ);
  }
  for (const t of scopedApi.definitions) out.set(t.name, t.name.startsWith('get_') ? SCOPED_DETAIL : SCOPED_LIST);
  return out;
}

export const OUTPUT_SCHEMAS: ReadonlyMap<string, Schema> = build();

const validator = new AjvJsonSchemaValidator();
const compiled = new Map<string, (value: unknown) => { valid: boolean; errorMessage?: string }>();

/**
 * The structured form of a successful answer, or why it cannot have one. The text answer is unchanged either way;
 * callers turn a refusal into an error that still carries the text, so no data is hidden.
 */
export function structuredAnswer(tool: string, text: string): { structured: Record<string, unknown> } | { problem: string } | null {
  const schema = OUTPUT_SCHEMAS.get(tool);
  if (!schema) return null;
  let value: unknown;
  try { value = JSON.parse(text); } catch { return { problem: 'the answer is not JSON' }; }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return { problem: 'the answer is not a JSON object' };
  let check = compiled.get(tool);
  if (!check) {
    check = validator.getValidator(schema as never) as unknown as (value: unknown) => { valid: boolean; errorMessage?: string };
    compiled.set(tool, check);
  }
  const result = check(value);
  return result.valid ? { structured: value as Record<string, unknown> } : { problem: result.errorMessage ?? 'the answer does not match the declared output' };
}
