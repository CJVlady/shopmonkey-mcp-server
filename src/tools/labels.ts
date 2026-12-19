import type { Tool } from '../types/tools.js';
import { shopmonkeyRequest, sanitizePathParam, ShopmonkeyRequestError } from '../client.js';
import { markLastUpstreamNoop } from '../journal.js';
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

/** Shopmonkey answers 400 API-1168a0 "This label is already assigned" when the record already carries the label. */
export function isAlreadyAssigned(error: unknown): boolean {
  return error instanceof ShopmonkeyRequestError && error.status === 400
    && (error.code === 'API-1168a0' || /already assigned/i.test(error.message));
}

const MAX_BULK = 50;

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
    description: 'Assign an existing label (found via list_labels) to an entity such as an Order or Customer. '
      + 'A label the record already carries counts as done (alreadyAssigned: true), not as an error. '
      + `Pass entityIds (up to ${MAX_BULK}) instead of entityId to label many records of the same entity type in one call.`,
    inputSchema: {
      type: 'object' as const,
      properties: {
        labelId: { type: 'string', description: 'The ID of the label to assign' },
        entity: { type: 'string', enum: ENTITY_TYPES, description: 'The type of entity to assign the label to (e.g. "Order")' },
        entityId: { type: 'string', description: 'The ID of the entity to assign the label to' },
        entityIds: { type: 'array', items: { type: 'string' }, minItems: 1, maxItems: MAX_BULK, description: `Several entity IDs of the same type (up to ${MAX_BULK}); use instead of entityId` },
      },
      required: ['labelId', 'entity'],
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
    return { content: [{ type: 'text', text: JSON.stringify(data) }] };
  },

  async get_label(args) {
    if (!args.id) return { content: [{ type: 'text', text: 'Error: id is required' }], isError: true };
    const data = await shopmonkeyRequest<Label>('GET', `/label/${sanitizePathParam(String(args.id))}`);
    return { content: [{ type: 'text', text: JSON.stringify(data) }] };
  },

  async assign_label(args) {
    if (!args.labelId) return { content: [{ type: 'text', text: 'Error: labelId is required' }], isError: true };
    if (!args.entity) return { content: [{ type: 'text', text: 'Error: entity is required' }], isError: true };
    const many = Array.isArray(args.entityIds);
    if (many === (args.entityId !== undefined)) {
      return { content: [{ type: 'text', text: 'Error: pass exactly one of entityId or entityIds' }], isError: true };
    }
    const ids = (many ? (args.entityIds as unknown[]) : [args.entityId]).map(v => String(v ?? ''));
    if (ids.length === 0 || ids.length > MAX_BULK || ids.some(id => !id)) {
      return { content: [{ type: 'text', text: `Error: give 1 to ${MAX_BULK} non-empty entity IDs` }], isError: true };
    }
    if (new Set(ids).size !== ids.length) return { content: [{ type: 'text', text: 'Error: entityIds has duplicates' }], isError: true };

    const path = `/label/${sanitizePathParam(String(args.labelId))}/assign`;
    const entity = String(args.entity);
    const results: Array<{ entityId: string; assigned: boolean; alreadyAssigned?: true; error?: string }> = [];
    for (const entityId of ids) {
      try {
        await shopmonkeyRequest<{ id: string }>('PUT', path, { entity, entityId });
        results.push({ entityId, assigned: true });
      } catch (error) {
        if (isAlreadyAssigned(error)) {
          markLastUpstreamNoop();
          results.push({ entityId, assigned: true, alreadyAssigned: true });
        } else if (!many) {
          throw error;
        } else {
          results.push({ entityId, assigned: false, error: error instanceof Error ? error.message : String(error) });
        }
      }
    }
    const failed = results.filter(r => !r.assigned).length;
    const text = many
      ? JSON.stringify({ labelId: args.labelId, entity, assigned: results.length - failed, failed, results })
      : JSON.stringify({ labelId: args.labelId, entity, ...results[0] });
    return { content: [{ type: 'text', text }], ...(failed ? { isError: true } : {}) };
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
      return { content: [{ type: 'text', text: JSON.stringify({ removed: false, verified: true, label: label.name, orderId, note: 'The order does not carry this label.' }) }] };
    }
    await shopmonkeyRequest('DELETE', `/label/${sanitizePathParam(labelId)}/assign`, { entity: 'Order', entityId: orderId });
    const after = has(await shopmonkeyRequest('GET', path));
    return { content: [{ type: 'text', text: JSON.stringify({ removed: true, verified: after === false, label: label.name, orderId }) }] };
  },
};
