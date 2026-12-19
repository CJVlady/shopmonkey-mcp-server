import type { Tool } from '../types/tools.js';
import { findRoute, LIVE_NOTES, routeAccess, routeMayNeedConfirm, type FieldSpec, type RouteSpec } from '../catalog/index.js';
import type { ToolHandlerMap } from '../types/tools.js';
import { executeRoute } from './api.js';
import * as purchasing from './purchasing.js';

// Named tools for the shop-floor work a service writer, parts person and
// technicians do every day. Each one is a thin, typed front for a single
// documented route: its input schema is built from the generated catalog, and
// the call goes through the same validated executor as get_api_data and
// execute_api_write. Read tools start with get_/list_/search_ so the server
// keeps classifying them as read-only.

export const NAMED_ROUTES: ReadonlyArray<readonly [name: string, routeId: string]> = [
  // Estimate and repair-order lines inside a service
  ['add_labor_to_service', 'POST /order/:orderId/service/:serviceId/labor'],
  ['update_service_labor', 'PUT /order/:orderId/service/:serviceId/labor/:id'],
  ['remove_service_labor', 'DELETE /order/:orderId/service/:serviceId/labor/:id'],
  ['add_part_to_service', 'POST /order/:orderId/service/:serviceId/part'],
  ['update_service_part', 'PUT /order/:orderId/service/:serviceId/part/:id'],
  ['remove_service_part', 'DELETE /order/:orderId/service/:serviceId/part/:id'],
  ['add_fee_to_service', 'POST /order/:orderId/service/:serviceId/fee'],
  ['update_service_fee', 'PUT /order/:orderId/service/:serviceId/fee/:id'],
  ['remove_service_fee', 'DELETE /order/:orderId/service/:serviceId/fee/:id'],
  ['add_subcontract_to_service', 'POST /order/:orderId/service/:serviceId/subcontract'],
  ['update_service_subcontract', 'PUT /order/:orderId/service/:serviceId/subcontract/:id'],
  ['remove_service_subcontract', 'DELETE /order/:orderId/service/:serviceId/subcontract/:id'],
  ['add_tire_to_service', 'POST /order/:orderId/service/:serviceId/tire'],
  ['update_service_tire', 'PUT /order/:orderId/service/:serviceId/tire/:id'],
  ['remove_service_tire', 'DELETE /order/:orderId/service/:serviceId/tire/:id'],
  ['remove_service_from_order', 'DELETE /order/:orderId/service/:id'],
  // Orders: approvals, pricing, board, documents
  ['list_order_authorizations', 'GET /order/:id/authorization'],
  ['create_order_authorization', 'POST /order/:id/authorization'],
  ['update_order_authorization', 'PUT /order/:id/authorization/:authorizationId'],
  ['calculate_order_pricing', 'POST /order/:id/calculated_pricing'],
  ['move_order', 'PUT /order/:id/move'],
  ['get_order_pdf', 'GET /order/:id/pdf'],
  ['add_order_file', 'POST /order/:id/file'],
  ['remove_order_file', 'DELETE /order/:id/file/:fileId'],
  ['list_order_parts', 'GET /order/:orderId/part'],
  ['get_order_parts_summary', 'GET /order/:orderId/part/summary'],
  ['list_order_tires', 'GET /order/:orderId/tire'],
  ['reserve_order_inventory', 'PUT /order/:orderId/bulk_reserve'],
  ['list_customer_orders', 'GET /customer/:id/order'],
  ['list_vehicle_orders', 'GET /vehicle/:id/order'],
  ['list_workflow_orders', 'GET /workflow/list/:statusId'],
  // Inspections (MPI)
  ['create_inspection', 'POST /inspection'],
  ['update_inspection', 'PUT /inspection/:id'],
  ['delete_inspection', 'DELETE /inspection/:id'],
  ['add_inspection_item', 'POST /inspection/:id/item'],
  ['update_inspection_item', 'PUT /inspection/:id/item/:itemId'],
  ['remove_inspection_item', 'DELETE /inspection/:id/item/:itemId'],
  ['add_inspection_item_file', 'POST /inspection/:id/item/:itemId/file'],
  ['add_inspection_status_detail', 'POST /inspection/item/:itemId/status_detail'],
  ['update_inspection_status_detail', 'PUT /inspection/item/:itemId/status_detail/:statusDetailId'],
  // Time clock
  ['clock_in', 'POST /timesheet/clock_in'],
  ['clock_out', 'PUT /timesheet/:id/clock_out'],
  ['update_timesheet_note', 'PUT /timesheet/:id/note'],
  ['get_timesheet', 'GET /timesheet/:id'],
  ['list_time_tracking_users', 'GET /timesheet/user/detail'],
  // Parts, inventory, purchasing, returns
  ['search_inventory_parts', 'POST /inventory_part/search'],
  ['create_inventory_part', 'POST /inventory_part'],
  ['update_inventory_part', 'PUT /inventory_part/:id'],
  ['get_part_availability', 'GET /inventory_part/:sku/availability'],
  ['search_compatible_parts', 'POST /part/compatible_options'],
  ['search_purchase_orders', 'POST /purchase_order/search'],
  ['get_purchase_order_activity', 'GET /purchase_order/:id/activity'],
  ['search_part_returns', 'POST /part_return/search'],
  // Web-app routes (catalog/webapp-routes.ts): returns and cores, vendor invoice numbers on purchase orders.
  // receive_purchase_order and create_part_return read before they write: they live in purchasing.ts.
  ['get_part_return', 'GET /part_return/:id'],
  ['update_part_return', 'PUT /part_return/:id'],
  ['delete_part_return', 'DELETE /part_return/:id'],
  ['update_purchase_order', 'PUT /purchase_order/:id'],
  ['add_internal_note', 'POST /message/internal'],
  // Customer contacts and vehicle logs
  ['add_customer_email', 'POST /customer/:id/email'],
  ['update_customer_email', 'PUT /customer/:id/email/:emailId'],
  ['remove_customer_email', 'DELETE /customer/:id/email/:emailId'],
  ['update_customer_phone', 'PUT /customer/:id/phone_number/:phoneNumberId'],
  ['remove_customer_phone', 'DELETE /customer/:id/phone_number/:phoneNumberId'],
  ['list_vehicle_mileage', 'GET /vehicle/:parentId/mileage'],
  ['record_vehicle_mileage', 'POST /vehicle/:id/mileage'],
  // Customer messages and payments
  ['list_messages', 'GET /message'],
  ['get_message', 'GET /message/:id'],
  ['send_message', 'POST /message'],
  ['record_refund', 'POST /integration/payment/manual/refund'],
  ['delete_payment', 'DELETE /integration/payment/manual/:id'],
];

const JSON_TYPES: Record<string, string> = {
  string: 'string', number: 'number', integer: 'integer', boolean: 'boolean', array: 'array', object: 'object',
};

export function fieldSchema(field: FieldSpec): Record<string, unknown> {
  const schema: Record<string, unknown> = {};
  const type = JSON_TYPES[field.type];
  if (type) schema.type = type;
  if (field.enum) schema.enum = field.enum;
  const note = [field.description, field.deprecated ? 'Deprecated.' : ''].filter(Boolean).join(' ') || `Documented ${field.type} field`;
  schema.description = note.length > 160 ? `${note.slice(0, 157)}...` : note;
  return schema;
}

function objectSchema(fields: FieldSpec[], description: string) {
  const properties: Record<string, object> = {};
  for (const f of fields) properties[f.name] = fieldSchema(f);
  const required = fields.filter(f => f.required).map(f => f.name);
  return { type: 'object', description, properties, additionalProperties: false, ...(required.length ? { required } : {}) };
}

export function inputSchemaFor(route: RouteSpec): Tool['inputSchema'] {
  const properties: Record<string, object> = {};
  const required: string[] = [];
  for (const p of route.pathParams) {
    properties[p.name] = { type: 'string', ...(p.enum ? { enum: p.enum } : {}), ...(p.description ? { description: p.description } : {}) };
    if (!route.path.includes(`:${p.name}?`)) required.push(p.name);
  }
  if (route.query.length) {
    // Query values travel as strings; objects such as `where` may be given as JSON or as an object.
    properties.query = objectSchema(route.query.map(q => ({ ...q, type: 'any' })), 'Query-string parameters');
  }
  if (route.body) {
    const fields = route.body.fields;
    const union = new Set(fields.map(f => f.name)).size !== fields.length;
    if (!fields.length || union) {
      properties.body = { type: ['object', 'array'], description: 'JSON body (Shopmonkey does not publish a single field list for this route)' };
    } else {
      properties.body = objectSchema(fields, 'JSON body');
      if (fields.some(f => f.required)) required.push('body');
    }
  }
  // Soft deletes (/:action) are confirmed only for action=delete; executeRoute checks the actual call.
  // A body that may set deleted: true (a soft delete) is confirmed like a DELETE, so the tool takes confirm too.
  if (routeMayNeedConfirm(route)) {
    properties.confirm = { type: 'boolean', description: 'true after the owner approved this deletion, payment or customer message' };
  }
  return { type: 'object', properties, additionalProperties: false, ...(required.length ? { required } : {}) };
}

function routeFor(routeId: string): RouteSpec {
  const route = findRoute({ routeId });
  if (!route) throw new Error(`named tool points at unknown route ${routeId}`);
  return route;
}

export const definitions: Tool[] = [...NAMED_ROUTES.map(([name, routeId]): Tool => {
  const route = routeFor(routeId);
  const verb = routeAccess(route) === 'read' ? 'Reads' : 'Changes live data';
  return {
    name,
    description: `${route.title}${route.description && route.description !== route.title ? ` — ${route.description}` : ''}. ${verb}: Shopmonkey ${route.method} /v3${route.path}.${LIVE_NOTES[routeId] ? ` ${LIVE_NOTES[routeId]}` : ''}`,
    inputSchema: inputSchemaFor(route),
  };
}), ...purchasing.definitions];

export const handlers: ToolHandlerMap = { ...Object.fromEntries(NAMED_ROUTES.map(([name, routeId]) => {
  const route = routeFor(routeId);
  return [name, async (args: Record<string, unknown>) => {
    const pathParams: Record<string, unknown> = {};
    for (const p of route.pathParams) pathParams[p.name] = args[p.name];
    const extra = Object.keys(args).filter(k => k !== 'query' && k !== 'body' && k !== 'confirm' && !(k in pathParams));
    if (extra.length) {
      return { content: [{ type: 'text', text: `Error: unknown argument(s) ${extra.join(', ')}; body fields go inside "body", query parameters inside "query"` }], isError: true };
    }
    return executeRoute(route, { pathParams, query: args.query, body: args.body, confirm: args.confirm });
  }];
})), ...purchasing.handlers };
