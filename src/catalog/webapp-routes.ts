import type { FieldSpec, RouteSpec } from './types.js';

// Routes the Shopmonkey web app itself calls on the same /v3 API, which shopmonkey.dev does not publish.
// Read from the app's code (build 5fea45ca, 2026-12-15; unchanged in build 8fd85031) and checked live before use (docs/LIVE-ACCEPTANCE.md).
// They go through the same validator as documented routes; only the fields listed here are accepted.
const S = (name: string, description?: string, values?: string[]) => ({ name, type: 'string', required: false, ...(values ? { enum: values } : {}), ...(description ? { description } : {}) });
const N = (name: string, description?: string) => ({ name, type: 'number', required: false, ...(description ? { description } : {}) });
const B = (name: string, description?: string) => ({ name, type: 'boolean', required: false, ...(description ? { description } : {}) });
const A = (name: string, description?: string) => ({ name, type: 'array', required: false, ...(description ? { description } : {}) });
const required = (field: FieldSpec): FieldSpec => ({ ...field, required: true });

// The app's own enums (PartReturnStatus, PartReturnCreditMethod, PartReturnType in build 8fd85031).
export const RETURN_STATUS = ['NotReady', 'Ready', 'Returned', 'Refunded', 'NotRefundable'];
export const RETURN_REASON = ['Defective', 'Not Needed', 'Warranty', 'Wrong Part', 'Other'];
const CREDIT_METHOD = ['Credit', 'Card', 'Cash', 'Check', 'Other'];
const RETURN_PART_TYPE = ['PartReturn', 'InventoryPartReturn', 'PurchaseOrderPartReturn', 'TireReturn', 'InventoryTireReturn', 'PurchaseOrderTireReturn'];
const RETURN_FIELDS = [
  S('status', 'NotReady, Ready (waiting for pickup), Returned (left the shop), Refunded (credit received), NotRefundable', RETURN_STATUS),
  N('amountCents', 'Credit expected or received, in cents'),
  N('quantity'),
  S('creditInvoiceNumber', "The vendor's credit memo number"),
  S('creditMethod', 'How the credit came back', CREDIT_METHOD),
  S('vendorInvoiceNumber', 'The original vendor invoice'),
  S('reason', 'Part returns only', RETURN_REASON),
  S('referenceId', 'RA or core tag number'),
  S('note'),
  S('returnedDate', 'ISO date; only kept when status is Returned or Refunded'),
  S('refundedDate', 'ISO date; only kept when status is Refunded'),
];
// Sent by the return form when purchase-order and return taxes are on for the location.
const RETURN_TAX_FIELDS = [
  S('taxConfigId'), B('taxable'), B('taxableGST'), B('taxableHST'), B('taxablePST'),
  N('taxCents'), N('gstCents'), N('hstCents'), N('pstCents'), N('taxPercent'), N('gstPercent'), N('hstPercent'), N('pstPercent'),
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
    id: 'POST /part_return', method: 'POST', path: '/part_return', resource: 'part_return', source: 'webapp',
    title: 'Create a part or core return',
    description: 'The body the app sends: the return form plus one link (partId or tireId for an order line, purchaseOrderPartId or purchaseOrderTireId for a PO line, inventoryPartId or inventoryTireId for stock) and its partReturnPartType; returnType (PartReturn or CoreReturn) only from an order line, where core returns are made. No vendorId: Shopmonkey takes the vendor from the linked line. create_part_return builds this from an order line.',
    pathParams: [], query: [],
    body: { fields: [
      required(S('partReturnPartType', 'Where the return comes from', RETURN_PART_TYPE)),
      S('returnType', 'PartReturn or CoreReturn (order lines only)', ['PartReturn', 'CoreReturn']),
      S('partId', 'Order part line'), S('tireId', 'Order tire line'),
      S('purchaseOrderPartId', 'PO part line'), S('purchaseOrderTireId', 'PO tire line'),
      S('inventoryPartId', 'Inventory part'), S('inventoryTireId', 'Inventory tire'),
      ...RETURN_FIELDS, ...RETURN_TAX_FIELDS,
    ] },
  },
  {
    id: 'DELETE /part_return/:id', method: 'DELETE', path: '/part_return/:id', resource: 'part_return', source: 'webapp',
    title: 'Delete a part or core return',
    description: 'Removes a return the app shows under Returns (DELETE with no body, as the app sends it). Shopmonkey restores stock for an inventory-linked part whose return had left the shop.',
    pathParams: [{ name: 'id', type: 'string', required: true }], query: [],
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
    id: 'POST /purchase_order', method: 'POST', path: '/purchase_order', resource: 'purchase_order', source: 'webapp',
    title: 'Create a draft purchase order',
    description: 'A manual PO in Draft, as the app creates one from an order: vendorId, optional orderId and note, and lines. A part line as the app maps an order part: {costCents, id: "temp-<anything>", inventoryPartId, name, number, part: {id: <order part id>, serviceId}, quantity, receivedQuantity: 0, returnedQuantity: 0, sku, taxable}; part links it to the order line. Places no order with the vendor.',
    pathParams: [], query: [],
    body: { fields: [
      required(S('vendorId')), S('orderId', 'The work order the lines come from'), S('note'),
      A('parts', 'PO part lines'), A('tires', 'PO tire lines'),
    ] },
  },
  {
    id: 'PUT /purchase_order/:id', method: 'PUT', path: '/purchase_order/:id', resource: 'purchase_order', source: 'webapp',
    title: 'Update purchase order details',
    description: "Records the vendor's invoice number or the note on a purchase order. The note is replaced: read it first and send the whole text. Lines, quantities, status and the PO number are not changed through this route: receive lines with receive_purchase_order. (externalNumber is left out on purpose: Shopmonkey shows it as the PO number, so setting it renames the PO; seen live 2026-12-15.)",
    pathParams: [{ name: 'id', type: 'string', required: true }], query: [],
    body: { fields: [S('invoiceNumber', "Vendor's invoice number"), S('note', 'Replaces the whole note')] },
  },
];

/**
 * The PO save the app sends when lines are received (PUT /purchase_order/:id with the whole PO form). Used only by
 * receive_purchase_order, which builds the body from the PO it has just read: it is not in WEBAPP_ROUTES, so
 * execute_api_write and update_purchase_order stay limited to invoiceNumber and note. externalNumber is never sent
 * (the app fills it from the shown number; any other value renames the PO).
 */
export const PO_RECEIVE_ROUTE: RouteSpec = {
  id: 'PUT /purchase_order/:id', method: 'PUT', path: '/purchase_order/:id', resource: 'purchase_order', source: 'webapp',
  title: 'Receive purchase order lines',
  description: 'The whole PO form as read, with new received quantities and the status the app derives from them.',
  pathParams: [{ name: 'id', type: 'string', required: true }], query: [],
  body: { fields: [
    B('customGst'), B('customHst'), B('customPst'), B('customTax'),
    A('fees'), S('invoiceNumber'), S('note'), S('orderId'),
    required(A('parts')), required(S('status', undefined, ['Draft', 'Ordered', 'Received', 'Fulfilled', 'Cancelled'])), required(A('tires')),
    S('vendorId'),
  ] },
};
