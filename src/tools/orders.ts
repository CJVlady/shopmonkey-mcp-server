import type { Tool } from '../types/tools.js';
import { shopmonkeyRequest, sanitizePathParam, getDefaultLocationId, RECORD_ID } from '../client.js';
import type { Order } from '../types/shopmonkey.js';
import type { ToolHandlerMap, ToolResponse } from '../types/tools.js';
import type { BinaryPayload } from '../client.js';
import { orderWindow } from './order-window.js';
import { pickFields } from '../types/tools.js';

/** The documents get_order_file can fetch (document_type of GET /order/:id/pdf). */
const FILE_TYPES = ['invoice', 'estimate', 'repairOrder', 'worksheet', 'inspection'];

export const definitions: Tool[] = [
  {
    name: 'list_orders',
    description: 'List work orders. Filter by exact document type, customer, number, workflow stage, archive state or location. Filtered skips count matching orders.',
    inputSchema: {
      type: 'object' as const,
      additionalProperties: false,
      properties: {
        number: { type: 'string', description: 'Exact order number including any leading zeros' },
        archived: { type: 'boolean', description: 'Explicit archive state. False selects active documents of any type.' },
        workflowStatusId: { type: 'string', description: 'Exact workflow column ID, separate from document type' },
        status: { type: 'string', enum: ['Estimate', 'RepairOrder', 'Invoice'], description: 'Filter by order status' },
        customerId: { type: 'string', description: 'Filter orders by customer ID' },
        locationId: { type: 'string', description: 'Filter by location ID (for multi-location shops). Defaults to SHOPMONKEY_LOCATION_ID env var if set.' },
        limit: { type: 'integer', minimum: 1, maximum: 100, description: 'Maximum number of results to return (default: 25)' },
        skip: { type: 'integer', minimum: 0, description: 'Number of records to skip for pagination (default: 0)' },
      },
    },
  },
  {
    name: 'get_order',
    description: 'Get detailed information about a single work order by its ID.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        id: { type: 'string', description: 'The work order ID' },
      },
      required: ['id'],
      additionalProperties: false,
    },
  },
  {
    name: 'get_order_file',
    description: 'The PDF of one order as a file (an MCP blob resource), so the client can save it or attach it to a mail; get_order_pdf gives the same PDF as base64 text.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        orderId: { type: 'string', description: 'The ID (not the number) of the order' },
        documentType: { type: 'string', enum: [...FILE_TYPES], description: 'Which document (default invoice)' },
      },
      required: ['orderId'],
      additionalProperties: false,
    },
  },
  {
    name: 'create_order',
    description:
      'Create a new work order in Shopmonkey. Note that the API frequently ignores `status` on create and returns an Estimate; this tool detects that and corrects it with a follow-up update, reporting what it had to do.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        customerId: { type: 'string', description: 'Customer ID to associate with the order' },
        vehicleId: { type: 'string', description: 'Vehicle ID to associate with the order' },
        status: { type: 'string', enum: ['Estimate', 'RepairOrder', 'Invoice'], description: 'Initial order status' },
        locationId: { type: 'string', description: 'Location ID for multi-location shops. Defaults to SHOPMONKEY_LOCATION_ID env var if set.' },
        name: { type: 'string', description: 'Order title shown on the work order (e.g. "Front brake job")' },
        complaint: { type: 'string', description: "Customer's stated concern. This is the order-level note field — what the customer told you." },
        recommendation: { type: 'string', description: 'Shop recommendation / suggested approach, stored alongside the complaint.' },
        serviceWriterId: { type: 'string', description: 'User ID of the service writer (from list_users)' },
        dueDate: { type: 'string', description: 'When the work is promised, ISO 8601 (e.g. 2026-12-20T17:00:00Z)' },
        purchaseOrderNumber: { type: 'string', description: "The customer's or fleet's PO number printed on the order" },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'update_service',
    description:
      "Update a service already on a work order — its note or its name. Use this to set a service note, because add_service_to_order's note is overwritten by the canned service's own note when one is copied in. The write is verified by read-back.",
    inputSchema: {
      type: 'object' as const,
      properties: {
        orderId: { type: 'string', description: 'The work order ID the service belongs to' },
        serviceId: { type: 'string', description: 'The service ID to update (from list_services)' },
        note: { type: 'string', description: 'Service note text' },
        name: { type: 'string', description: 'Service name' },
      },
      required: ['orderId', 'serviceId'],
      additionalProperties: false,
    },
  },
  {
    name: 'update_order',
    description:
      'Update fields on an existing work order, including its notes. Every write is read back and the result reports which fields actually persisted — this API accepts unknown or unsupported fields, ignores them, and still answers 200.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        id: { type: 'string', description: 'The work order ID to update' },
        status: { type: 'string', enum: ['Estimate', 'RepairOrder', 'Invoice'], description: 'New order status' },
        customerId: { type: 'string', description: 'New customer ID' },
        vehicleId: { type: 'string', description: 'New vehicle ID' },
        name: { type: 'string', description: 'New order title' },
        complaint: { type: 'string', description: "Customer's stated concern. This is the order-level note field — what the customer told you." },
        recommendation: { type: 'string', description: 'Shop recommendation / suggested approach, stored alongside the complaint.' },
        serviceWriterId: { type: 'string', description: 'User ID of the service writer (from list_users)' },
        dueDate: { type: 'string', description: 'When the work is promised, ISO 8601 (e.g. 2026-12-20T17:00:00Z)' },
        completedDate: { type: 'string', description: 'When the work was completed, ISO 8601' },
        purchaseOrderNumber: { type: 'string', description: "The customer's or fleet's PO number printed on the order" },
        archived: { type: 'boolean', description: 'true archives the order (paid and closed), false brings it back to the board' },
      },
      required: ['id'],
      additionalProperties: false,
    },
  },
];

const UPDATE_FIELDS = ['status', 'customerId', 'vehicleId', 'name', 'complaint', 'recommendation',
  'serviceWriterId', 'dueDate', 'completedDate', 'purchaseOrderNumber', 'archived'];
const CREATE_FIELDS = ['customerId', 'vehicleId', 'status', 'locationId', 'name', 'complaint', 'recommendation',
  'serviceWriterId', 'dueDate', 'purchaseOrderNumber'];

/** Fields whose stored value should be compared against what was sent. */
const VERIFIED_FIELDS = ['status', 'name', 'complaint', 'recommendation', 'customerId', 'vehicleId',
  'serviceWriterId', 'dueDate', 'completedDate', 'purchaseOrderNumber', 'archived'];
/** Shopmonkey stores dates in its own ISO form (milliseconds, Z): these compare as instants. */
const DATE_FIELDS = new Set(['dueDate', 'completedDate']);

function sameValue(key: string, sent: unknown, stored: unknown): boolean {
  if (stored === sent) return true;
  if (!DATE_FIELDS.has(key) || typeof sent !== 'string' || typeof stored !== 'string') return false;
  const a = Date.parse(sent), b = Date.parse(stored);
  return Number.isFinite(a) && a === b;
}

function diffApplied(sent: Record<string, unknown>, stored: Record<string, unknown>) {
  const applied: string[] = [];
  const ignored: Record<string, unknown> = {};
  for (const key of VERIFIED_FIELDS) {
    if (!(key in sent)) continue;
    if (sameValue(key, sent[key], stored[key])) applied.push(key);
    else ignored[key] = { requested: sent[key], stored: stored[key] ?? null };
  }
  return { applied, ignored };
}

export const handlers: ToolHandlerMap = {
  async list_orders(args) {
    const { rows } = await orderWindow(args);
    return { content: [{ type: 'text', text: JSON.stringify(rows) }] };
  },

  async get_order(args) {
    if (!args.id) return { content: [{ type: 'text', text: 'Error: id is required' }], isError: true };
    const data = await shopmonkeyRequest<Order>('GET', `/order/${sanitizePathParam(String(args.id))}`);
    return { content: [{ type: 'text', text: JSON.stringify(data) }] };
  },

  async get_order_file(args) {
    const orderId = String(args.orderId ?? '');
    const type = args.documentType === undefined ? 'invoice' : String(args.documentType);
    if (!RECORD_ID.test(orderId)) return { content: [{ type: 'text', text: 'Error: orderId must be the ID of one order' }], isError: true };
    if (!FILE_TYPES.includes(type)) return { content: [{ type: 'text', text: `Error: documentType must be one of: ${FILE_TYPES.join(', ')}` }], isError: true };
    const file = await shopmonkeyRequest<BinaryPayload>('GET', `/order/${orderId}/pdf`, undefined, { document_type: type });
    if (!file?.base64 || !/^application\/pdf/i.test(file.contentType)) return { content: [{ type: 'text', text: 'Error: Shopmonkey did not answer with a PDF' }], isError: true };
    return { content: [
      { type: 'text', text: JSON.stringify({ orderId, documentType: type, mimeType: 'application/pdf', byteLength: file.byteLength }) },
      { type: 'resource', resource: { uri: `shopmonkey-file://order/${orderId}/${type}.pdf`, mimeType: 'application/pdf', blob: file.base64 } },
    ] } as unknown as ToolResponse;
  },

  async create_order(args) {
    const body = pickFields(args, CREATE_FIELDS);
    if (!body.locationId) {
      const defaultId = getDefaultLocationId();
      if (defaultId) body.locationId = defaultId;
    }

    let order = await shopmonkeyRequest<Order>('POST', '/order', body);
    const id = String((order as unknown as Record<string, unknown>).id ?? '');
    const corrections: string[] = [];

    // POST /order accepts `status` and creates an Estimate regardless. A
    // follow-up PUT does honour it, so the discrepancy is repaired here rather
    // than left for the caller to notice — or not notice.
    let stored = order as unknown as Record<string, unknown>;
    let { ignored } = diffApplied(body, stored);
    if (id && Object.keys(ignored).length > 0) {
      const retry = pickFields(ignored as Record<string, unknown>, UPDATE_FIELDS);
      for (const k of Object.keys(retry)) retry[k] = body[k];
      if (Object.keys(retry).length > 0) {
        order = await shopmonkeyRequest<Order>('PUT', `/order/${sanitizePathParam(id)}`, retry);
        stored = order as unknown as Record<string, unknown>;
        corrections.push(...Object.keys(retry));
        ignored = diffApplied(body, stored).ignored;
      }
    }

    return {
      content: [{ type: 'text', text: JSON.stringify({
        created: true,
        id: stored.id,
        number: stored.number,
        correctedAfterCreate: corrections,
        stillNotApplied: Object.keys(ignored).length > 0 ? ignored : undefined,
        order,
      }) }],
    };
  },

  async update_order(args) {
    if (!args.id) return { content: [{ type: 'text', text: 'Error: id is required' }], isError: true };
    const id = sanitizePathParam(String(args.id));
    const body = pickFields(args, UPDATE_FIELDS);
    if (Object.keys(body).length === 0) {
      return { content: [{ type: 'text', text: 'Error: nothing to update — pass at least one field' }], isError: true };
    }

    const order = await shopmonkeyRequest<Order>('PUT', `/order/${id}`, body);
    const { applied, ignored } = diffApplied(body, order as unknown as Record<string, unknown>);

    return {
      content: [{ type: 'text', text: JSON.stringify({
        id: args.id,
        applied,
        ignored: Object.keys(ignored).length > 0 ? ignored : undefined,
        allApplied: Object.keys(ignored).length === 0,
        order,
      }) }],
      isError: applied.length === 0,
    };
  },

  async update_service(args) {
    if (!args.orderId) return { content: [{ type: 'text', text: 'Error: orderId is required' }], isError: true };
    if (!args.serviceId) return { content: [{ type: 'text', text: 'Error: serviceId is required' }], isError: true };

    const orderId = sanitizePathParam(String(args.orderId));
    const serviceId = sanitizePathParam(String(args.serviceId));
    const body = pickFields(args, ['name', 'note']);
    if (Object.keys(body).length === 0) {
      return { content: [{ type: 'text', text: 'Error: pass a name or a note to change' }], isError: true };
    }

    await shopmonkeyRequest('PUT', `/order/${orderId}/service/${serviceId}`, body);

    // Read back from the service list, the one place services reliably appear.
    const services = await shopmonkeyRequest<unknown[]>('GET', `/order/${orderId}/service`);
    const found = (Array.isArray(services) ? services : [])
      .map((s) => s as Record<string, unknown>)
      .find((s) => String(s.id) === String(args.serviceId));

    const { applied, ignored } = (() => {
      const a: string[] = []; const ig: Record<string, unknown> = {};
      for (const k of Object.keys(body)) {
        if (found && found[k] === body[k]) a.push(k);
        else ig[k] = { requested: body[k], stored: found ? found[k] ?? null : 'service not found after update' };
      }
      return { applied: a, ignored: ig };
    })();

    return {
      content: [{ type: 'text', text: JSON.stringify({
        orderId: args.orderId,
        serviceId: args.serviceId,
        applied,
        ignored: Object.keys(ignored).length > 0 ? ignored : undefined,
        allApplied: Object.keys(ignored).length === 0,
        service: found ?? null,
      }) }],
      isError: applied.length === 0,
    };
  },
};
