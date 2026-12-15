// Live write acceptance on self-contained test records (customer, vehicle, order), all removed at the end.
// Each request is validated by the MCP's own buildRequest before it is allowed into the plan.
import { writeFileSync, readFileSync } from 'node:fs';
const { findRoute, buildRequest } = await import('../../dist/catalog/index.js');
const { definitions: namedTools } = await import('../../dist/tools/route-tools.js');

const TAG = 'MCP acceptance';
const S = [];
// A step is one route call, or with `tool` and `args` one MCP tool call that reads before it writes (routeId names the
// route it writes). e2eOnly steps run only through the deployed server (runner-e2e.js): the in-tab runner skips them.
const step = (key, routeId, { path = {}, query = {}, body, capture, cleanup = false, check, tool, args, e2eOnly = false } = {}) =>
  S.push({ key, routeId, path, query, body, capture, cleanup, check, ...(tool ? { tool, args } : {}), ...(e2eOnly ? { e2eOnly } : {}) });

step('customer.create', 'POST /customer', { body: { customerType: 'Customer', firstName: 'MCP', lastName: 'Acceptance Test', note: `${TAG}: test record, removed after the run` }, capture: { customerId: 'id' } });
step('customer.update', 'PUT /customer/:id', { path: { id: '{{customerId}}' }, body: { companyName: 'MCP Acceptance' } });
step('customer.email.add', 'POST /customer/:id/email', { path: { id: '{{customerId}}' }, body: { email: 'mcp-acceptance@example.com' }, capture: { emailId: 'email:mcp-acceptance@example.com' } });
step('customer.email.update', 'PUT /customer/:id/email/:emailId', { path: { id: '{{customerId}}', emailId: '{{emailId}}' }, body: { marketingOptIn: false } });
step('customer.email.delete', 'DELETE /customer/:id/email/:emailId', { path: { id: '{{customerId}}', emailId: '{{emailId}}' }, cleanup: true });
step('vehicle.create', 'POST /vehicle', { body: { size: 'LightDuty', customerId: '{{customerId}}', year: 2018, make: 'Toyota', model: 'Camry', note: `${TAG}: test record` }, capture: { vehicleId: 'id' } });
step('vehicle.update', 'PUT /vehicle/:id', { path: { id: '{{vehicleId}}' }, body: { color: 'Gray' } });
step('vehicle.mileage.add', 'POST /vehicle/:id/mileage', { path: { id: '{{vehicleId}}' }, body: { mileage: 12345, type: 'ManualEntry' }, capture: { mileageId: 'id' } });
step('vehicle.mileage.delete', 'DELETE /vehicle/:id/mileage/:mileageLogId', { path: { id: '{{vehicleId}}', mileageLogId: '{{mileageId}}' }, cleanup: true });
step('order.create', 'POST /order', { body: { customerId: '{{customerId}}', vehicleId: '{{vehicleId}}', name: `${TAG} test order (will be deleted)`, complaint: `${TAG}: test order created by Claude, removed after the run` }, capture: { orderId: 'id' } });
step('order.update', 'PUT /order/:id', { path: { id: '{{orderId}}' }, query: { includeOrder: false }, body: { recommendation: `${TAG}: update check` } });
step('service.add', 'POST /order/:orderId/service', { path: { orderId: '{{orderId}}' }, query: { includeOrder: false }, body: [{ name: 'MCP test service', note: TAG }], capture: { serviceId: 'name:MCP test service' } });
step('service.update', 'PUT /order/:orderId/service/:id', { path: { orderId: '{{orderId}}', id: '{{serviceId}}' }, query: { includeOrder: false }, body: { note: `${TAG}: updated` } });
const lines = [
  ['labor', { name: 'MCP test labor', hours: 1, rateCents: 10000 }, { hours: 2 }],
  ['part', { name: 'MCP test part', quantity: 1, retailCostCents: 1000, wholesaleCostCents: 500 }, { quantity: 2 }],
  ['fee', { name: 'MCP test fee', amountCents: 100, feeType: 'FixedCents' }, { amountCents: 200 }],
  ['subcontract', { name: 'MCP test sublet', retailCostCents: 5000, costCents: 4000 }, { retailCostCents: 6000 }],
  ['tire', { name: 'MCP test tire', quantity: 1, retailCostCents: 9000, wholesaleCostCents: 7000 }, { quantity: 2 }],
];
for (const [kind, add, update] of lines) {
  step(`${kind}.add`, `POST /order/:orderId/service/:serviceId/${kind}`, { path: { orderId: '{{orderId}}', serviceId: '{{serviceId}}' }, query: { includeOrder: false }, body: add, capture: { [`${kind}Id`]: `name:${add.name}` } });
  step(`${kind}.update`, `PUT /order/:orderId/service/:serviceId/${kind}/:id`, { path: { orderId: '{{orderId}}', serviceId: '{{serviceId}}', id: `{{${kind}Id}}` }, query: { includeOrder: false }, body: update });
}
step('readback.services', 'GET /order/:orderId/service', { path: { orderId: '{{orderId}}' }, check: 'lines' });
step('pricing.calculate', 'POST /order/:id/calculated_pricing', { path: { id: '{{orderId}}' }, body: { authorizedServiceIds: ['{{serviceId}}'] }, check: 'pricing' });
step('label.assign', 'PUT /label/:id/assign', { path: { id: '{{labelId}}' }, body: { entity: 'Order', entityId: '{{orderId}}' } });
step('order.move', 'PUT /order/:id/move', { path: { id: '{{orderId}}' }, body: { workflowStatusId: '{{status2}}' } });
step('order.authorize', 'POST /order/:id/authorization', { path: { id: '{{orderId}}' }, body: { date: '{{now}}', method: 'InPerson', authorized: ['{{serviceId}}'], note: TAG }, capture: { authorizationId: 'id' } });
step('inspection.create', 'POST /inspection', { body: { orderId: '{{orderId}}', name: 'MCP test inspection' }, capture: { inspectionId: 'id' } });
step('inspection.item.add', 'POST /inspection/:id/item', { path: { id: '{{inspectionId}}' }, body: { name: 'MCP test item', status: 'Green', message: TAG }, capture: { itemId: 'name:MCP test item' } });
step('inspection.item.update', 'PUT /inspection/:id/item/:itemId', { path: { id: '{{inspectionId}}', itemId: '{{itemId}}' }, body: { status: 'Yellow' } });
step('inspection.item.delete', 'DELETE /inspection/:id/item/:itemId', { path: { id: '{{inspectionId}}', itemId: '{{itemId}}' }, cleanup: true });
step('inspection.delete', 'DELETE /inspection/:id', { path: { id: '{{inspectionId}}' }, cleanup: true });
step('payment.charge', 'POST /integration/payment/manual/charge', { body: { orderId: '{{orderId}}', amountCents: 1, paymentType: 'Other', recordedDate: '{{now}}', note: `${TAG}: 1 cent, deleted right after`, provider: 'Manual' }, capture: { paymentId: 'id' } });
step('payment.delete', 'DELETE /integration/payment/manual/:id', { path: { id: '{{paymentId}}' }, cleanup: true });
step('timesheet.clockIn', 'POST /timesheet/clock_in', { body: { activity: 'Order', orderId: '{{orderId}}', technicianId: '{{meId}}', clockInPlatform: 'Web', note: TAG }, capture: { timesheetId: 'id' } });
step('timesheet.clockOut', 'PUT /timesheet/:id/clock_out', { path: { id: '{{timesheetId}}' }, body: { clockOutPlatform: 'Web' } });
step('timesheet.delete', 'DELETE /timesheet/:id', { path: { id: '{{timesheetId}}' }, cleanup: true });
step('webhook.create', 'POST /webhook', { body: { name: `${TAG} (deleted)`, url: 'https://example.com/mcp-acceptance', triggers: [], enabled: false }, capture: { webhookId: 'id' } });
step('webhook.update', 'PUT /webhook/:id', { path: { id: '{{webhookId}}' }, body: { enabled: false, name: `${TAG} (deleted soon)` } });
step('webhook.delete', 'DELETE /webhook/:id', { path: { id: '{{webhookId}}' }, cleanup: true });
// Purchasing on the test order: a manual draft PO for the test part line under an existing vendor, received in full,
// then a part return and a core return each taken to Refunded with a test credit memo and removed (one return per
// line at a time, as on the order screen), then the PO deleted, all before the line and order cleanup below.
const P = { e2eOnly: true };
const RETURN_NOTE = `${TAG}: test return, deleted after the run`;
step('po.create', 'POST /purchase_order', { ...P, body: {
  orderId: '{{orderId}}', vendorId: '{{vendorId}}', note: `${TAG}: test PO, deleted after the run`, tires: [],
  // The line as the app maps an order part onto a new PO (part links it to the order line).
  parts: [{ costCents: 500, id: 'temp-mcp-acceptance-1', inventoryPartId: null, name: 'MCP test part', number: '', part: { id: '{{partId}}', serviceId: '{{serviceId}}' },
    quantity: 2, receivedQuantity: 0, returnedQuantity: 0, sku: null, taxable: false, taxableGST: false, taxableHST: false, taxablePST: false }],
}, capture: { poId: 'id', poLineId: 'at:parts.0.id', poNumber: 'at:number' }, check: 'poCreated' });
step('po.receive', 'PUT /purchase_order/:id', { ...P, tool: 'receive_purchase_order', args: { id: '{{poId}}', invoiceNumber: 'MCP-ACC-1', lines: [{ lineId: '{{poLineId}}', receivedQuantity: 2 }] }, check: 'poReceive' });
step('po.readback', 'GET /purchase_order/:id', { ...P, path: { id: '{{poId}}' }, check: 'poReceived' });
for (const [kind, type, extra] of [['part', 'Part', { reason: 'Wrong Part', vendorInvoiceNumber: 'MCP-ACC-1' }], ['core', 'Core', { amountCents: 100, status: 'Ready' }]]) {
  const id = `{{return${type}Id}}`;
  step(`return.${kind}.create`, 'POST /part_return', { ...P, tool: 'create_part_return', args: { orderId: '{{orderId}}', partId: '{{partId}}', type, quantity: 1, note: RETURN_NOTE, ...extra }, capture: { [`return${type}Id`]: 'id' }, check: 'returnCreated' });
  step(`return.${kind}.returned`, 'PUT /part_return/:id', { ...P, path: { id }, body: { status: 'Returned', returnedDate: '{{now}}' } });
  step(`return.${kind}.refunded`, 'PUT /part_return/:id', { ...P, path: { id }, body: { status: 'Refunded', refundedDate: '{{now}}', creditInvoiceNumber: 'MCP-ACC-CM-1', creditMethod: 'Credit' } });
  step(`return.${kind}.readback`, 'GET /part_return/:id', { ...P, path: { id }, check: 'returnRefunded' });
  step(`return.${kind}.delete`, 'DELETE /part_return/:id', { ...P, path: { id }, cleanup: true });
}
step('po.delete', 'DELETE /purchase_order/:id', { ...P, path: { id: '{{poId}}' }, cleanup: true });
for (const [kind] of lines) step(`${kind}.delete`, `DELETE /order/:orderId/service/:serviceId/${kind}/:id`, { path: { orderId: '{{orderId}}', serviceId: '{{serviceId}}', id: `{{${kind}Id}}` }, query: { includeOrder: false }, cleanup: true });
step('service.delete', 'DELETE /order/:orderId/service/:id', { path: { orderId: '{{orderId}}', id: '{{serviceId}}' }, query: { includeOrder: false }, cleanup: true });
step('order.softDelete', 'PATCH /order/:id/:action', { path: { id: '{{orderId}}', action: 'delete' }, body: { reason: `${TAG} cleanup`, deleteAppointments: true }, cleanup: true });
step('vehicle.softDelete', 'PATCH /vehicle/:id/:action', { path: { id: '{{vehicleId}}', action: 'delete' }, body: {}, cleanup: true });
step('customer.softDelete', 'PATCH /customer/:id/:action', { path: { id: '{{customerId}}', action: 'delete' }, body: {}, cleanup: true });

// Validate each request against the documented contract with placeholder values.
const fill = v => typeof v === 'string' ? v.replace(/\{\{[^}]+\}\}/g, 'x') : Array.isArray(v) ? v.map(fill) : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, fill(x)])) : v;
const bad = [];
const plan = S.map(s => {
  const route = findRoute({ routeId: s.routeId });
  if (!route) { bad.push(`${s.key}: unknown route ${s.routeId}`); return null; }
  if (s.tool) {
    // A tool step: the tool must exist and its arguments must fit its schema (the tool checks the rest itself).
    const tool = namedTools.find(t => t.name === s.tool);
    if (!tool) { bad.push(`${s.key}: unknown tool ${s.tool}`); return null; }
    const allowed = Object.keys(tool.inputSchema.properties ?? {});
    const extra = Object.keys(s.args).filter(k => !allowed.includes(k));
    const missing = (tool.inputSchema.required ?? []).filter(k => s.args[k] === undefined);
    if (extra.length || missing.length) bad.push(`${s.key}: ${s.tool} arguments ${extra.length ? `not in its schema: ${extra.join(', ')}` : ''}${missing.length ? ` missing: ${missing.join(', ')}` : ''}`);
    return { ...s, method: route.method, template: route.path };
  }
  const built = buildRequest(route, { pathParams: fill(s.path), query: s.query, body: fill(s.body) });
  if (!built.ok) bad.push(`${s.key}: ${built.errors.join('; ')}`);
  return { ...s, method: route.method, template: route.path };
});
if (bad.length) { console.error(bad.join('\n')); process.exit(1); }
writeFileSync(new URL('./writes.json', import.meta.url), JSON.stringify(plan));
const template = readFileSync(new URL('./writes-runner.template.js', import.meta.url), 'utf8');
writeFileSync(new URL('./runner-writes.js', import.meta.url), template.replace('__PLAN__', JSON.stringify(plan)));
console.log('write steps', plan.length, 'routes', new Set(plan.map(p => p.routeId)).size, 'tool steps', plan.filter(p => p.tool).length, 'e2e only', plan.filter(p => p.e2eOnly).length);
