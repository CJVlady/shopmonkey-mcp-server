import { approvalRequired } from '../approval.js';
import type { Tool } from '../types/tools.js';
import { shopmonkeyRequest, getDefaultLocationId, RECORD_ID, ShopmonkeyRequestError } from '../client.js';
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
  {
    name: 'record_internal_payment',
    description:
      'Close the shop\'s own invoice as internal: records its whole balance as one payment of type Other with the note "Internal". No money ' +
      'moves. Call it only when the owner asked to close this order. Works only on an invoice whose customer is the shop\'s own record (set on ' +
      'the server), with no payment on it yet and a total and balance equal to expectedAmountCents; anything ' +
      'else is refused before any write (a customer\'s payment goes through create_payment). Reads the order back: verified is true when it is paid in full.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        orderId: { type: 'string', description: 'The ID (not the number) of the order' },
        expectedAmountCents: { type: 'integer', description: 'The invoice total the owner was told, in integer cents; refused when the order says another amount' },
      },
      required: ['orderId', 'expectedAmountCents'],
      additionalProperties: false,
    },
  },
];

interface InvoiceRead {
  id?: string; number?: string; customerId?: string | null; locationId?: string; status?: string; deleted?: boolean; paid?: boolean;
  totalCostCents?: number | null; remainingCostCents?: number | null; paidCostCents?: number | null;
}

// Orders whose internal payment is being recorded, or ended without a clear answer, and until when no second one may
// start: two calls at once must not both pass the checks, nor a repeat before an uncertain payment becomes visible.
const held = new Map<string, number>();
const HOLD_MS = 10 * 60_000;

/**
 * Why this order is not the shop's own unpaid invoice of `amount` cents, or null when it is. This is the whole reason
 * record_internal_payment may run without the owner's form (the owner's choice, 2026-12-15): the shop's customer record
 * is pinned in the server's settings, every other fact comes from Shopmonkey, and a missing one refuses.
 */
function notInternal(order: InvoiceRead, orderId: string, amount: number): string | null {
  const house = process.env.SHOPMONKEY_HOUSE_CUSTOMER_ID?.trim();
  const location = getDefaultLocationId()?.trim();
  if (!house || !location) return 'SHOPMONKEY_HOUSE_CUSTOMER_ID or SHOPMONKEY_LOCATION_ID is not set on the server';
  if (order?.id !== orderId || order.deleted !== false || order.locationId !== location) return 'the order was not found at this location';
  if (order.status !== 'Invoice') return `the order is ${order.status ?? 'of unknown status'}, not an invoice`;
  if (order.customerId !== house) return 'the customer is not the shop itself';
  if (order.paid !== false || order.paidCostCents !== 0) return 'something was already paid on it';
  if (order.totalCostCents !== amount || order.remainingCostCents !== amount) return `its total is ${order.totalCostCents} and its balance ${order.remainingCostCents} cents, not ${amount}`;
  return null;
}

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
      return approvalRequired('recording a payment moves money. Confirm with the owner, then repeat the call with confirm: true.');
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

  async record_internal_payment(args) {
    const refuse = (why: string) => ({ content: [{ type: 'text', text: `Error: ${why}; nothing was recorded.` }], isError: true });
    const orderId = String(args.orderId ?? '');
    if (!RECORD_ID.test(orderId)) return refuse('orderId must be the ID of one order');
    const amountCents = args.expectedAmountCents;
    if (typeof amountCents !== 'number' || !Number.isInteger(amountCents) || amountCents <= 0) return refuse('expectedAmountCents must be a positive integer (cents, not dollars)');
    if ((held.get(orderId) ?? 0) > Date.now()) return refuse('a payment on this order is being recorded, or ended without a clear answer less than 10 minutes ago: read list_payments first');
    held.set(orderId, Date.now() + HOLD_MS);
    let uncertain = false;
    try {
      const order = await shopmonkeyRequest<InvoiceRead>('GET', `/order/${orderId}`);
      const why = notInternal(order, orderId, amountCents);
      if (why) return refuse(why);
      const existing = await shopmonkeyRequest<Payment[]>('POST', '/integration/payment/search', { limit: 1, where: { orderId } });
      if (!Array.isArray(existing) || existing.length > 0) return refuse('the order already has a payment');
      uncertain = true;
      let payment: Payment;
      try {
        payment = await shopmonkeyRequest<Payment>('POST', '/integration/payment/manual/charge', {
          orderId, amountCents, paymentType: 'Other', recordedDate: new Date().toISOString(), provider: 'Manual', note: 'Internal',
        });
      } catch (error) {
        const status = error instanceof ShopmonkeyRequestError ? error.status : null;
        // A 4xx is Shopmonkey's clear no. A timeout, a 5xx or an unreadable 200 may hide a recorded payment.
        uncertain = !(status !== null && status >= 400 && status < 500);
        if (!uncertain) throw error;
        return { content: [{ type: 'text', text: `Error: ${error instanceof Error ? error.message : String(error)} The payment may have been recorded: read list_payments for this order before anything else. This tool refuses a second one for 10 minutes.` }], isError: true };
      }
      uncertain = false;
      // The payment is in: a failed read-back must not read as a refusal.
      const after = await shopmonkeyRequest<InvoiceRead>('GET', `/order/${orderId}`).catch(() => undefined);
      return { content: [{ type: 'text', text: JSON.stringify({
        recorded: true, verified: after?.paid === true && after.remainingCostCents === 0, paymentId: payment?.id, orderId, number: order.number, amountCents,
      }, null, 2) }] };
    } finally {
      if (!uncertain) held.delete(orderId);
    }
  },
};
