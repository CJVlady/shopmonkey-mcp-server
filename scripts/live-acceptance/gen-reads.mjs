// Builds the in-page runner for the live read acceptance. Every request is produced by the MCP's own
// buildRequest (dist/catalog), so what runs in the browser is exactly what the MCP would send.
import { writeFileSync, readFileSync } from 'node:fs';
const { ROUTES, routeAccess, buildRequest } = await import('../../dist/catalog/index.js');

const reads = ROUTES.filter(r => routeAccess(r) === 'read');
const limitQ = r => (r.query.some(q => q.name === 'limit') ? { limit: 1 } : {});
const limitB = r => (r.body ? (r.body.fields.some(f => f.name === 'limit') ? { limit: 1 } : {}) : undefined);

// Inputs for read routes whose documented body needs real values.
const special = {
  'POST /customer/email/search': { body: { emails: ['nobody@example.com'] } },
  'POST /customer/phone_number/search': { body: { phoneNumbers: [{ number: '+12245550100' }] } },
  'POST /inventory_part/sku_exists': { body: { sku: 'ZZ-NOT-A-SKU' } },
  'POST /inventory_tire/sku_exists': { body: { sku: 'ZZ-NOT-A-SKU' } },
  'POST /part/compatible_options': { body: { compatibleId: 0, vcdbVehicleId: '0' } },
  'POST /timesheet/search': { body: { limit: 1 } },
};

// Path parameters filled from earlier answers: param -> pool key.
const sources = {
  'GET /appointment/:id': { id: 'appointment' }, 'GET /brand/:id': { id: 'brand' }, 'GET /brand/template/:id': { id: 'brandTemplate' },
  'GET /canned_service/:id': { id: 'cannedService' }, 'GET /company/:id': { id: 'company' }, 'GET /company/:id/config': { id: 'company' },
  'GET /customer/:id': { id: 'customer' }, 'GET /customer/:id/order': { id: 'customer' }, 'GET /customer/:id/vehicle': { id: 'customer' },
  'GET /customer/:parentId/deferred_service': { parentId: 'customer' }, 'GET /inspection_template/:id': { id: 'inspectionTemplate' },
  'GET /inspection_template/item/:parentId/status_detail/:id': { parentId: 'templateItem', id: 'templateStatusDetail' },
  'GET /inspection/:id': { id: 'inspection' }, 'GET /inspection/item/:id': { id: 'inspectionItem' },
  'GET /inventory_category/:id': { id: 'invCategory' }, 'GET /inventory_category/template/:id': { id: 'invCategoryTemplate' },
  'GET /inventory_fee/:id': { id: 'invFee' }, 'GET /inventory_labor/:id': { id: 'invLabor' }, 'GET /inventory_part/:id': { id: 'invPart' },
  'GET /inventory_part/:sku/availability': { sku: 'partSku' }, 'GET /inventory_part/template/:id': { id: 'invPartTemplate' },
  'GET /inventory_tire/:id': { id: 'invTire' }, 'GET /inventory_tire/:sku/availability': { sku: 'tireSku' },
  'GET /inventory_tire/template/:id': { id: 'invTireTemplate' }, 'GET /inventory_transfer/:id': { id: 'transfer' },
  'GET /inventory_transfer/:transferId/item': { transferId: 'transfer' }, 'GET /label/:id': { id: 'label' },
  'GET /labor_matrix/:id': { id: 'laborMatrix' }, 'GET /labor_rate/:id': { id: 'laborRate' }, 'GET /message_template/:id': { id: 'messageTemplate' },
  'GET /message_thread_metadata/:id': { id: 'threadMeta' }, 'GET /message/:id': { id: 'message' }, 'GET /order/:id': { id: 'order' },
  'GET /order/:id/authorization': { id: 'order' }, 'GET /order/:id/pdf': { id: 'order' }, 'GET /order/:orderId/part': { orderId: 'order' },
  'GET /order/:orderId/part/summary': { orderId: 'order' }, 'GET /order/:orderId/service': { orderId: 'order' },
  'GET /order/:orderId/tire': { orderId: 'order' }, 'GET /order/:orderId/tire/summary': { orderId: 'order' },
  'GET /payment_term/:id': { id: 'paymentTerm' }, 'GET /pricing_matrix/:id': { id: 'pricingMatrix' },
  'GET /pricing_matrix/template/:id': { id: 'pricingMatrixTemplate' }, 'GET /purchase_order/:id': { id: 'po' },
  'GET /purchase_order/:id/activity': { id: 'po' }, 'GET /purchase_order/:id/pdf': { id: 'po' },
  'GET /referral_source/:id': { id: 'referral' }, 'GET /role/:id': { id: 'role' }, 'GET /statement/:id': { id: 'statement' },
  'GET /statement/:parentId/order': { parentId: 'statement' }, 'GET /tax_config/:id': { id: 'taxConfig' }, 'GET /timesheet/:id': { id: 'timesheet' },
  'GET /tire_model/:id': { id: 'tireModel' }, 'GET /tire_model/template/:id': { id: 'tireModelTemplate' }, 'GET /user/:id': { id: 'user' },
  'GET /user/:id/notification_config': { id: 'user' }, 'GET /vehicle/:id': { id: 'vehicle' }, 'GET /vehicle/:id/image': { id: 'vehicle' },
  'GET /vehicle/:id/order': { id: 'vehicle' }, 'GET /vehicle/:parentId/deferred_service': { parentId: 'vehicle' },
  'GET /vehicle/:parentId/engine_log': { parentId: 'vehicle' }, 'GET /vehicle/:parentId/mileage': { parentId: 'vehicle' },
  'GET /vehicle/:parentId/order_detail': { parentId: 'vehicle' }, 'GET /vehicle/:parentId/owners': { parentId: 'vehicle' },
  'GET /vehicle/:parentId/tire_pressure_log': { parentId: 'vehicle' },
  'GET /vehicle/:region/:vehicleGroup/:year/:makeId/:modelId/:submodelId?': { region: '=US', vehicleGroup: '=LightDuty', year: 'year', makeId: 'makeId', modelId: 'modelId' },
  'GET /vehicle/license_plate/:region/:plate': { region: 'plateRegion', plate: 'plate' },
  'GET /vehicle/makes/:region/:vehicleGroup/:year': { region: '=US', vehicleGroup: '=LightDuty', year: 'year' },
  'GET /vehicle/models/:region/:vehicleGroup/:year/:makeId': { region: '=US', vehicleGroup: '=LightDuty', year: 'year', makeId: 'makeId' },
  'GET /vehicle/submodels/:region/:vehicleGroup/:year/:makeId/:modelId': { region: '=US', vehicleGroup: '=LightDuty', year: 'year', makeId: 'makeId', modelId: 'modelId' },
  'GET /vehicle/vin/:vin': { vin: 'vin' }, 'GET /vehicle/years/:region/:vehicleGroup': { region: '=US', vehicleGroup: '=LightDuty' },
  'GET /vendor/:id': { id: 'vendor' }, 'GET /vendor/template/:id': { id: 'vendorTemplate' }, 'GET /webhook/:id': { id: '=wh_acceptance_probe' },
  'GET /workflow_status/:id': { id: 'workflowStatus' }, 'GET /workflow/:id': { id: 'workflowColumn' }, 'GET /workflow/list/:statusId': { statusId: 'workflowStatus' },
};
const queryFor = {
  'GET /order/:id/pdf': { document_type: 'invoice' },
  'GET /purchase_order/cart/order': { orderId: '@order', provider: ['PartsTech'] },
  'GET /purchase_order/cart/swap': { orderId: '@order', provider: 'PartsTech' },
  'GET /role_notification_config': { roleId: '@role' },
};

const out = [];
const problems = [];
for (const r of reads) {
  const needsPath = r.pathParams.length > 0;
  const placeholders = Object.fromEntries(r.pathParams.map(p => [p.name, p.enum ? String(p.enum[0]) : 'x']));
  const q = { ...limitQ(r) };
  for (const [k, v] of Object.entries(queryFor[r.id] ?? {})) q[k] = typeof v === 'string' && v.startsWith('@') ? 'x' : v;
  const sp = special[r.id] ?? {};
  const body = sp.body ?? limitB(r);
  const built = buildRequest(r, { pathParams: placeholders, query: q, body });
  if (!built.ok) { problems.push(`${r.id}: ${built.errors.join('; ')}`); continue; }
  if (needsPath && !sources[r.id]) { problems.push(`${r.id}: no source`); continue; }
  out.push({
    id: r.id, method: r.method, template: r.path,
    params: sources[r.id] ?? {},
    query: Object.fromEntries(Object.entries({ ...limitQ(r), ...(queryFor[r.id] ?? {}) })),
    body: built.body ?? null,
    phase: needsPath || Object.values(queryFor[r.id] ?? {}).some(v => String(v).startsWith('@')) ? 2 : 1,
  });
}
if (problems.length) { console.error(problems.join('\n')); process.exit(1); }
writeFileSync(new URL('./reads.json', import.meta.url), JSON.stringify(out));
const template = readFileSync(new URL('./reads-runner.template.js', import.meta.url), 'utf8');
writeFileSync(new URL('./runner-reads.js', import.meta.url), template.replace('__PLAN__', JSON.stringify(out)));
console.log('read requests', out.length, 'phase1', out.filter(x => x.phase === 1).length, 'phase2', out.filter(x => x.phase === 2).length);
