import type { Tool } from '@modelcontextprotocol/sdk/types.js';
import { shopmonkeyRequest, fetchAllRecordsPost, sanitizePathParam, getDefaultLocationId } from '../client.js';
import type { InventoryPart, InventoryTire } from '../types/shopmonkey.js';
import type { ToolHandlerMap } from '../types/tools.js';

export const definitions: Tool[] = [
  {
    name: 'list_inventory_parts',
    description: 'List parts from Shopmonkey inventory (documented POST /inventory_part/search). Supports pagination.',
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
    name: 'get_inventory_part',
    description: 'Get detailed information about a single inventory part by its ID.',
    inputSchema: { type: 'object' as const, properties: { id: { type: 'string', description: 'The inventory part ID' } }, required: ['id'], additionalProperties: false },
  },
  {
    name: 'list_inventory_tires',
    description: 'List tires from Shopmonkey inventory. Supports pagination.',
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
    name: 'search_parts',
    description: 'Search the parts catalog in Shopmonkey. Use for finding parts by name, number, or description.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        query: { type: 'string', description: 'Search query for parts (name, part number, or description)' },
        limit: { type: 'number', description: 'Maximum number of results to return (default: 25)' },
        skip: { type: 'number', description: 'Number of records to skip for pagination (default: 0)' },
      },
      required: ['query'],
      additionalProperties: false,
    },
  },
];


export const handlers: ToolHandlerMap = {
  async list_inventory_parts(args) {
    const locationId = args.locationId !== undefined ? String(args.locationId) : getDefaultLocationId();
    const body: Record<string, unknown> = {};
    if (args.limit !== undefined) body.limit = Number(args.limit);
    if (args.skip !== undefined) body.skip = Number(args.skip);
    if (locationId) body.where = { locationId };

    const data = await shopmonkeyRequest<InventoryPart[]>('POST', '/inventory_part/search', body);
    return { content: [{ type: 'text', text: JSON.stringify(data, null, 2) }] };
  },

  async get_inventory_part(args) {
    if (!args.id) return { content: [{ type: 'text', text: 'Error: id is required' }], isError: true };
    const data = await shopmonkeyRequest<InventoryPart>('GET', `/inventory_part/${sanitizePathParam(String(args.id))}`);
    return { content: [{ type: 'text', text: JSON.stringify(data, null, 2) }] };
  },

  async list_inventory_tires(args) {
    const locationId = args.locationId !== undefined ? String(args.locationId) : getDefaultLocationId();
    const body: Record<string, unknown> = {};
    if (args.limit !== undefined) body.limit = Number(args.limit);
    if (args.skip !== undefined) body.skip = Number(args.skip);
    if (locationId) body.where = { locationId };

    const data = await shopmonkeyRequest<InventoryTire[]>('POST', '/inventory_tire/search', body);
    return { content: [{ type: 'text', text: JSON.stringify(data, null, 2) }] };
  },

  async search_parts(args) {
    if (!args.query) return { content: [{ type: 'text', text: 'Error: query is required' }], isError: true };
    const query = String(args.query).trim().toLowerCase();
    const tokens = query.match(/[a-z0-9.+-]{2,}/g) ?? [];
    const limit = typeof args.limit === 'number' ? args.limit : 25;
    const skip = typeof args.skip === 'number' ? args.skip : 0;
    const locationId = getDefaultLocationId();
    const { records } = await fetchAllRecordsPost<InventoryPart>(
      '/inventory_part/search', locationId ? { where: { locationId } } : undefined, { maxRecords: 1000 },
    );
    const matches = records.filter((part) => {
      const record = part as unknown as Record<string, unknown>;
      const haystack = [record.name, record.number, record.partNumber, record.sku, record.note, record.description]
        .filter((value): value is string => typeof value === 'string')
        .join(' ')
        .toLowerCase();
      return tokens.length > 0 && tokens.every((token) => haystack.includes(token));
    });
    return { content: [{ type: 'text', text: JSON.stringify(matches.slice(skip, skip + limit), null, 2) }] };
  },
};
