import type { Tool } from '../types/tools.js';
import { shopmonkeyRequest, sanitizePathParam } from '../client.js';
import type { Label } from '../types/shopmonkey.js';
import type { ToolHandlerMap } from '../types/tools.js';

// Straight from the Label resource's `entity` enum.
const ENTITY_TYPES = [
  'CannedService', 'CannedServiceFee', 'CannedServiceLabor', 'CannedServicePart',
  'CannedServiceTire', 'CannedServiceSubcontract', 'Customer', 'Fee', 'Labor',
  'Order', 'Part', 'Service', 'Subcontract', 'Vehicle',
];

/**
 * The labels agents put on orders. Only these come off without the owner's form (the owner's standing yes, 2026-12-15):
 * the name is read from Shopmonkey, never taken from the caller, so a label a person typed stays behind the gate of
 * DELETE /label/:id/assign.
 */
const AGENT_LABEL = /^(🤖|AI: |WAIT: )/u;

export const definitions: Tool[] = [
  {
    name: 'list_labels',
    description: 'List labels defined in Shopmonkey (custom tags such as "Warranty" or "Fleet"). Filter by exact name to find a label ID before assigning it.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        name: { type: 'string', description: 'Filter to labels with this exact name' },
        entity: { type: 'string', enum: ENTITY_TYPES, description: 'Filter to labels configured for this entity type (e.g. "Order")' },
        limit: { type: 'number', description: 'Maximum number of results to return (default: 50)' },
        skip: { type: 'number', description: 'Number of records to skip for pagination (default: 0)' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'get_label',
    description: 'Get a single label by its ID.',
    inputSchema: { type: 'object' as const, properties: { id: { type: 'string', description: 'The label ID' } }, required: ['id'], additionalProperties: false },
  },
  {
    name: 'assign_label',
    description: 'Assign an existing label (found via list_labels) to an entity such as an Order or Customer.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        labelId: { type: 'string', description: 'The ID of the label to assign' },
        entity: { type: 'string', enum: ENTITY_TYPES, description: 'The type of entity to assign the label to (e.g. "Order")' },
        entityId: { type: 'string', description: 'The ID of the entity to assign the label to' },
      },
      required: ['labelId', 'entity', 'entityId'],
      additionalProperties: false,
    },
  },
  {
    name: 'remove_ai_label',
    description: 'Take an agent label off one order when its reason is gone: only labels whose name starts with 🤖, "AI: " or "WAIT: ". '
      + 'The server reads the name from Shopmonkey and refuses any other label; a label a person typed stays. Removes it from this order '
      + 'only, the label itself is not deleted. Reads the order back: verified is true when the label is gone.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        labelId: { type: 'string', description: 'The ID of the label to take off' },
        orderId: { type: 'string', description: 'The ID (not the number) of the order' },
      },
      required: ['labelId', 'orderId'],
      additionalProperties: false,
    },
  },
];

export const handlers: ToolHandlerMap = {
  async list_labels(args) {
    const params: Record<string, string> = {};
    const where: Record<string, unknown> = {};
    if (args.name !== undefined) where.name = String(args.name);
    if (args.entity !== undefined) where.entity = String(args.entity);
    if (Object.keys(where).length > 0) params.where = JSON.stringify(where);
    if (args.limit !== undefined) params.limit = String(args.limit);
    if (args.skip !== undefined) params.skip = String(args.skip);

    const data = await shopmonkeyRequest<Label[]>('GET', '/label', undefined, params);
    return { content: [{ type: 'text', text: JSON.stringify(data, null, 2) }] };
  },

  async get_label(args) {
    if (!args.id) return { content: [{ type: 'text', text: 'Error: id is required' }], isError: true };
    const data = await shopmonkeyRequest<Label>('GET', `/label/${sanitizePathParam(String(args.id))}`);
    return { content: [{ type: 'text', text: JSON.stringify(data, null, 2) }] };
  },

  async assign_label(args) {
    if (!args.labelId) return { content: [{ type: 'text', text: 'Error: labelId is required' }], isError: true };
    if (!args.entity) return { content: [{ type: 'text', text: 'Error: entity is required' }], isError: true };
    if (!args.entityId) return { content: [{ type: 'text', text: 'Error: entityId is required' }], isError: true };

    const data = await shopmonkeyRequest<{ id: string }>(
      'PUT',
      `/label/${sanitizePathParam(String(args.labelId))}/assign`,
      { entity: String(args.entity), entityId: String(args.entityId) }
    );
    return { content: [{ type: 'text', text: JSON.stringify(data, null, 2) }] };
  },

  async remove_ai_label(args) {
    if (!args.labelId) return { content: [{ type: 'text', text: 'Error: labelId is required' }], isError: true };
    if (!args.orderId) return { content: [{ type: 'text', text: 'Error: orderId is required' }], isError: true };
    const labelId = String(args.labelId);
    const orderId = String(args.orderId);

    const label = await shopmonkeyRequest<Label>('GET', `/label/${sanitizePathParam(labelId)}`);
    if (label?.id !== labelId || typeof label.name !== 'string' || !AGENT_LABEL.test(label.name)) {
      return { content: [{ type: 'text', text: 'Error: this is not an agent label (its name must start with 🤖, "AI: " or "WAIT: "), so nothing was changed. A person takes off a label a person typed.' }], isError: true };
    }
    const path = `/order/${sanitizePathParam(orderId)}`;
    const has = (order: { labels?: Array<{ id: string }> }) => Array.isArray(order?.labels) ? order.labels.some(l => l.id === labelId) : null;
    const before = has(await shopmonkeyRequest('GET', path));
    if (before === false) {
      return { content: [{ type: 'text', text: JSON.stringify({ removed: false, verified: true, label: label.name, orderId, note: 'The order does not carry this label.' }, null, 2) }] };
    }
    await shopmonkeyRequest('DELETE', `/label/${sanitizePathParam(labelId)}/assign`, { entity: 'Order', entityId: orderId });
    const after = has(await shopmonkeyRequest('GET', path));
    return { content: [{ type: 'text', text: JSON.stringify({ removed: true, verified: after === false, label: label.name, orderId }, null, 2) }] };
  },
};
