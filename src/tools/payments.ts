import type { Tool } from '@modelcontextprotocol/sdk/types.js';
import { shopmonkeyRequest, getDefaultLocationId } from '../client.js';
import type { Payment } from '../types/shopmonkey.js';
import type { ToolHandlerMap } from '../types/tools.js';
import { findRoute } from '../catalog/index.js';

/** Payment types as published for manual refunds; the charge route takes the same values. */
const PAYMENT_TYPES = findRoute({ routeId: 'POST /integration/payment/manual/refund' })
  ?.body?.fields.find(f => f.name === 'paymentType')?.enum?.map(String) ?? ['Cash', 'Check', 'Card', 'ACH', 'Other'];

export const definitions: Tool[] = [
  {
    name: 'list_payments',
    description: 'List payments from Shopmonkey. Supports filtering and pagination.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        orderId: { type: 'string', description: 'Filter payments by work order ID' },
        locationId: { type: 'string', description: 'Filter by location ID. Defaults to SHOPMONKEY_LOCATION_ID env var if set.' },
        limit: { type: 'number', description: 'Maximum number of results to return (default: 25)' },
        skip: { type: 'number', description: 'Number of records to skip for pagination (default: 0)' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'get_payment',
    description: 'Get detailed information about a single payment by its ID.',
    inputSchema: { type: 'object' as const, properties: { id: { type: 'string', description: 'The payment ID' } }, required: ['id'], additionalProperties: false },
  },
  {
    name: 'create_payment',
    description:
      'Record a manual payment (cash, check, card taken outside Shopmonkey, ACH, financing...) against a work order ' +
      'through the documented POST /integration/payment/manual/charge.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        orderId: { type: 'string', description: 'Work order ID to apply the payment to' },
        amountCents: { type: 'number', description: 'Payment amount in integer cents. Example: $150.50 = 15050. NEVER send a decimal value.' },
        paymentType: { type: 'string', enum: [...PAYMENT_TYPES], description: 'Shopmonkey payment type (default Other)' },
        method: { type: 'string', description: 'Legacy alias of paymentType: cash, check, card/credit_card, ach, other' },
        recordedDate: { type: 'string', description: 'When the payment was taken, ISO 8601 (default: now)' },
        note: { type: 'string', description: 'Note stored on the payment' },
        notes: { type: 'string', description: 'Legacy alias of note' },
        confirm: { type: 'boolean', description: 'Must be true: recording money needs the owner\'s approval' },
      },
      required: ['orderId', 'amountCents', 'confirm'],
      additionalProperties: false,
    },
  },
];

const LEGACY_METHODS: Record<string, string> = {
  cash: 'Cash', check: 'Check', cheque: 'Check', card: 'Card', credit_card: 'Card', debit_card: 'Card',
  ach: 'ACH', other: 'Other', zelle: 'Zelle', venmo: 'Venmo', paypal: 'PayPal', financing: 'Financing',
};

function applyDefaultLocation(where: Record<string, unknown>): void {
  if (!where.locationId) {
    const defaultId = getDefaultLocationId();
    if (defaultId) where.locationId = defaultId;
  }
}

export const handlers: ToolHandlerMap = {
  async list_payments(args) {
    const where: Record<string, unknown> = {};
    if (args.orderId !== undefined) where.orderId = String(args.orderId);
    if (args.locationId !== undefined) where.locationId = String(args.locationId);
    applyDefaultLocation(where);
    const body: Record<string, unknown> = { where };
    if (args.limit !== undefined) body.limit = Number(args.limit);
    if (args.skip !== undefined) body.skip = Number(args.skip);

    const data = await shopmonkeyRequest<Payment[]>('POST', '/integration/payment/search', body);
    return { content: [{ type: 'text', text: JSON.stringify(data, null, 2) }] };
  },

  async get_payment(args) {
    if (!args.id) return { content: [{ type: 'text', text: 'Error: id is required' }], isError: true };
    const data = await shopmonkeyRequest<Payment[]>('POST', '/integration/payment/search', {
      limit: 1,
      where: { id: String(args.id) },
    });
    const payment = Array.isArray(data) ? data[0] : undefined;
    if (!payment) return { content: [{ type: 'text', text: 'Error: payment not found' }], isError: true };
    return { content: [{ type: 'text', text: JSON.stringify(payment, null, 2) }] };
  },

  async create_payment(args) {
    if (!args.orderId) return { content: [{ type: 'text', text: 'Error: orderId is required' }], isError: true };
    if (args.amountCents === undefined) return { content: [{ type: 'text', text: 'Error: amountCents is required' }], isError: true };
    if (!Number.isInteger(Number(args.amountCents)) || Number(args.amountCents) <= 0) {
      return { content: [{ type: 'text', text: 'Error: amountCents must be a positive integer (cents, not dollars). Example: $150.50 = 15050' }], isError: true };
    }
    if (args.confirm !== true) {
      return { content: [{ type: 'text', text: 'Error: recording a payment moves money. Confirm with the owner, then repeat the call with confirm: true.' }], isError: true };
    }
    const legacy = args.method === undefined ? undefined : LEGACY_METHODS[String(args.method).trim().toLowerCase()];
    if (args.method !== undefined && !legacy && args.paymentType === undefined) {
      return { content: [{ type: 'text', text: `Error: unknown method "${String(args.method)}"; use paymentType (${PAYMENT_TYPES.join(', ')})` }], isError: true };
    }
    const paymentType = args.paymentType !== undefined ? String(args.paymentType) : legacy ?? 'Other';
    if (!PAYMENT_TYPES.includes(paymentType)) {
      return { content: [{ type: 'text', text: `Error: paymentType must be one of: ${PAYMENT_TYPES.join(', ')}` }], isError: true };
    }
    const recordedDate = args.recordedDate !== undefined ? String(args.recordedDate) : new Date().toISOString();
    if (Number.isNaN(Date.parse(recordedDate))) {
      return { content: [{ type: 'text', text: 'Error: recordedDate must be an ISO 8601 date-time' }], isError: true };
    }
    // provider: "Manual" is required by the live API although the reference does not publish this body.
    const body: Record<string, unknown> = { orderId: String(args.orderId), amountCents: Number(args.amountCents), paymentType, recordedDate, provider: 'Manual' };
    const note = args.note ?? args.notes;
    if (note !== undefined) body.note = String(note);
    const data = await shopmonkeyRequest<Payment>('POST', '/integration/payment/manual/charge', body);
    return { content: [{ type: 'text', text: JSON.stringify(data, null, 2) }] };
  },
};
