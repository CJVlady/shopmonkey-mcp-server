import type { RouteSpec } from './types.js';

// Routes the Shopmonkey web app itself calls on the same /v3 API, which shopmonkey.dev does not publish.
// Read from the app's code (build 5fea45ca, 2026-12-15; unchanged in build 8fd85031) and checked live before use (docs/LIVE-ACCEPTANCE.md).
// They go through the same validator as documented routes; only the fields listed here are accepted.
const S = (name: string, description?: string, values?: string[]) => ({ name, type: 'string', required: false, ...(values ? { enum: values } : {}), ...(description ? { description } : {}) });
const N = (name: string, description?: string) => ({ name, type: 'number', required: false, ...(description ? { description } : {}) });

const RETURN_STATUS = ['NotReady', 'Ready', 'Returned', 'Refunded'];
const RETURN_FIELDS = [
  S('status', 'NotReady, Ready (waiting for pickup), Returned (left the shop), Refunded (credit received)', RETURN_STATUS),
  N('amountCents', 'Credit expected or received, in cents'),
  N('quantity'),
  S('creditInvoiceNumber', "The vendor's credit memo number"),
  S('creditMethod', 'How the credit came back', ['Card', 'Cash', 'Check', 'Other']),
  S('vendorInvoiceNumber', 'The original vendor invoice'),
  S('reason', 'Part returns only', ['Defective', 'Not Needed', 'Warranty', 'Wrong Part', 'Other']),
  S('referenceId', 'RA or core tag number'),
  S('note'),
  S('returnedDate', 'ISO date; only kept when status is Returned or Refunded'),
  S('refundedDate', 'ISO date; only kept when status is Refunded'),
];

export const WEBAPP_ROUTES: RouteSpec[] = [
  {
    id: 'GET /part_return/:id', method: 'GET', path: '/part_return/:id', resource: 'part_return', source: 'webapp',
    title: 'Get a part or core return', description: 'One part or core return with its status, credit and links.',
    pathParams: [{ name: 'id', type: 'string', required: true }], query: [],
  },
  {
    id: 'PUT /part_return/:id', method: 'PUT', path: '/part_return/:id', resource: 'part_return', source: 'webapp',
    title: 'Update a part or core return',
    description: 'Moves a return along (Ready, Returned, Refunded) and records the credit: the same change the Returns screen makes.',
    pathParams: [{ name: 'id', type: 'string', required: true }], query: [],
    body: { fields: RETURN_FIELDS },
  },
  {
    id: 'POST /message/internal', method: 'POST', path: '/message/internal', resource: 'message', source: 'webapp',
    title: 'Add an internal note to an order',
    description: 'A staff-only note on the order (data.internal is true); the customer never sees it. Not POST /message, which writes to the customer thread.',
    pathParams: [], query: [],
    body: { fields: [
      { name: 'orderId', type: 'string', required: true },
      { name: 'text', type: 'string', required: true },
      { name: 'customerId', type: 'string', required: false },
      { name: 'vehicleId', type: 'string', required: false },
    ] },
  },
  {
    id: 'PUT /purchase_order/:id', method: 'PUT', path: '/purchase_order/:id', resource: 'purchase_order', source: 'webapp',
    title: 'Update purchase order details',
    description: "Records the vendor's invoice number or the note on a purchase order. The note is replaced: read it first and send the whole text. Lines, quantities, status and the PO number are not changed through this route. (externalNumber is left out on purpose: Shopmonkey shows it as the PO number, so setting it renames the PO; seen live 2026-12-15.)",
    pathParams: [{ name: 'id', type: 'string', required: true }], query: [],
    body: { fields: [S('invoiceNumber', "Vendor's invoice number"), S('note', 'Replaces the whole note')] },
  },
];
