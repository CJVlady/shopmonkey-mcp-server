// Proves that every route in Shopmonkey's published API reference is reachable
// through this MCP server, end to end: an MCP client calls a tool, and the exact
// documented method, path, query and body reach the Shopmonkey API.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import { createServer } from '../server.js';
import { resetJournal } from '../journal.js';
import { ROUTES, WEBAPP_CENSUS, WEBAPP_NEVER, findRoute, matchRoute, needsConfirmation, neverReason, routeAccess, coverageSummary, type FieldSpec, type RouteSpec } from '../catalog/index.js';
import { NAMED_ROUTES } from '../tools/route-tools.js';

const SRC = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'src');
const originalFetch = globalThis.fetch;

type Call = { method: string; path: string; query: URLSearchParams; body?: unknown };
let calls: Call[] = [];
let replies: Array<{ status?: number; body?: unknown; contentType?: string; raw?: string }> = [];
let client: Client;
let server: ReturnType<typeof createServer>;

before(async () => {
  process.env.SHOPMONKEY_API_KEY = 'fixture-only';
  delete process.env.SHOPMONKEY_LOCATION_ID;
  delete process.env.SHOPMONKEY_COMPANY_ID;
  delete process.env.SHOPMONKEY_TOOL_PROFILE;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    calls.push({
      method: init?.method ?? 'GET',
      path: url.pathname,
      query: url.searchParams,
      body: init?.body ? JSON.parse(String(init.body)) : undefined,
    });
    const reply = replies.shift() ?? {};
    if (reply.raw !== undefined) {
      return new Response(reply.raw, { status: 200, headers: { 'Content-Type': reply.contentType ?? 'application/pdf' } });
    }
    return new Response(JSON.stringify(reply.body ?? { success: true, data: {} }), {
      status: reply.status ?? 200,
      headers: { 'Content-Type': 'application/json', 'Retry-After': '0' },
    });
  }) as typeof fetch;
  server = createServer();
  client = new Client({ name: 'coverage-fixture', version: '1' });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  await client.connect(b);
});

after(async () => {
  await client?.close();
  await server?.close();
  globalThis.fetch = originalFetch;
});

beforeEach(() => {
  resetJournal(); // the double-write check reads the journal: each test starts from an empty one
  calls = [];
  replies = [];
  process.env.MCP_ENABLE_WRITES = 'true';
  delete process.env.SHOPMONKEY_TOOL_PROFILE;
});

function sample(field: FieldSpec): unknown {
  if (field.enum) return field.enum[0];
  switch (field.type) {
    case 'integer': case 'number': return 1;
    case 'boolean': return true;
    case 'array': return [];
    case 'object': return {};
    default: return 'sample';
  }
}

/** Arguments that satisfy a route's documented contract, plus the request they must produce. */
function fixtureFor(route: RouteSpec) {
  const pathParams: Record<string, string> = {};
  let expectedPath = route.path;
  for (const p of route.pathParams) {
    const value = p.enum ? String(p.enum[0]) : `v-${p.name}`;
    pathParams[p.name] = value;
    expectedPath = expectedPath.replace(new RegExp(`:${p.name}\\??(?=/|$)`), encodeURIComponent(value));
  }
  const query: Record<string, unknown> = {};
  for (const q of route.query) {
    if (q.required) query[q.name] = q.enum ? q.enum[0] : 'sample';
  }
  if (route.query.some(q => q.name === 'limit')) query.limit = 5;
  let body: unknown;
  if (route.body) {
    const fields = route.body.fields;
    const union = new Set(fields.map(f => f.name)).size !== fields.length;
    if (union) body = [{ [fields[0].name]: sample(fields[0]) }];
    else body = Object.fromEntries(fields.filter(f => f.required).map(f => [f.name, sample(f)]));
    // Web-app routes refuse an empty change: send their first field.
    if (route.source === 'webapp' && body && !Object.keys(body as object).length) body = { [fields[0].name]: sample(fields[0]) };
  }
  return { pathParams, query, body, expectedPath: `/v3${expectedPath}` };
}

function text(result: Awaited<ReturnType<Client['callTool']>>): string {
  return (result.content as Array<{ text: string }>)[0].text;
}

test('the catalog holds every route of the published reference, once, with matching path parameters', () => {
  const summary = coverageSummary();
  assert.equal(summary.routes, 390);
  assert.equal(summary.read + summary.write, 390);
  assert.ok(summary.resources >= 45, `resources: ${summary.resources}`);
  assert.equal(new Set(ROUTES.map(r => r.id)).size, ROUTES.length);
  for (const r of ROUTES) {
    assert.equal(r.id, `${r.method} ${r.path}`);
    assert.ok(['GET', 'POST', 'PUT', 'PATCH', 'DELETE'].includes(r.method), r.id);
    const placeholders = [...r.path.matchAll(/:([A-Za-z_]+)/g)].map(m => m[1]).sort();
    assert.deepEqual(r.pathParams.map(p => p.name).sort(), placeholders, r.id);
  }
});

for (const route of ROUTES) {
  if (neverReason({ routeId: route.id })) {
    test(`refused on purpose, nothing sent: ${route.id}`, async () => {
      const f = fixtureFor(route);
      const result = await client.callTool({
        name: 'execute_api_write',
        arguments: { routeId: route.id, pathParams: f.pathParams, ...(f.body !== undefined ? { body: f.body } : {}), confirm: true },
      });
      assert.equal(result.isError, true);
      assert.match(text(result), /is never called by an agent: .+Do it in the Shopmonkey app\./);
      assert.equal(calls.length, 0);
    });
    continue;
  }
  test(`reachable through MCP: ${route.id}`, async () => {
    const f = fixtureFor(route);
    const tool = routeAccess(route) === 'read' ? 'get_api_data' : 'execute_api_write';
    const result = await client.callTool({
      name: tool,
      arguments: {
        routeId: route.id, pathParams: f.pathParams, query: f.query,
        ...(f.body !== undefined ? { body: f.body } : {}),
        ...(tool === 'execute_api_write' ? { confirm: true } : {}),
      },
    });
    assert.notEqual(result.isError, true, text(result));
    assert.equal(calls.length, 1, 'exactly one provider request');
    assert.equal(calls[0].method, route.method);
    assert.equal(calls[0].path, f.expectedPath);
    for (const [key, value] of Object.entries(f.query)) assert.equal(calls[0].query.get(key), String(value), key);
    assert.deepEqual(calls[0].body, f.body);
    const out = JSON.parse(text(result));
    assert.equal(out.route.routeId, route.id);
    assert.equal(out.request.path, f.expectedPath);
  });
}

test('route discovery tools find routes and give their full contract', async () => {
  process.env.MCP_ENABLE_WRITES = 'false';
  const found = JSON.parse(text(await client.callTool({ name: 'search_api_routes', arguments: { text: 'labor service', access: 'write' } })));
  assert.equal(found.catalog.routes, 390);
  assert.ok(found.routes.some((r: { routeId: string }) => r.routeId === 'POST /order/:orderId/service/:serviceId/labor'));
  const all = JSON.parse(text(await client.callTool({ name: 'search_api_routes', arguments: { limit: 400 } })));
  assert.equal(all.total, 390);
  assert.equal(all.routes.length, 390);
  const spec = JSON.parse(text(await client.callTool({ name: 'get_api_route', arguments: { method: 'post', path: '/v3/inventory_part' } })));
  assert.equal(spec.routeId, 'POST /inventory_part');
  assert.equal(spec.callWith, 'execute_api_write');
  assert.ok(spec.body.fields.length > 10);
  const byShape = JSON.parse(text(await client.callTool({ name: 'get_api_route', arguments: { method: 'GET', path: '/customer/:customerId/deferred_service' } })));
  assert.equal(byShape.routeId, 'GET /customer/:parentId/deferred_service');
  const missing = await client.callTool({ name: 'get_api_route', arguments: { routeId: 'GET /nope' } });
  assert.equal(missing.isError, true);
  assert.equal(calls.length, 0);
});

test('writes are hidden and refused unless MCP_ENABLE_WRITES=true; reads stay available', async () => {
  process.env.MCP_ENABLE_WRITES = 'false';
  const names = (await client.listTools()).tools.map(t => t.name);
  for (const n of ['search_api_routes', 'get_api_route', 'get_api_data']) assert.ok(names.includes(n), n);
  assert.ok(!names.includes('execute_api_write'));
  for (const [name, routeId] of NAMED_ROUTES) {
    assert.equal(names.includes(name), routeAccess(findRoute({ routeId })!) === 'read', name);
  }
  const refused = await client.callTool({ name: 'execute_api_write', arguments: { routeId: 'POST /order', body: {} } });
  assert.equal(refused.isError, true);
  assert.match(text(refused), /Unknown tool/);
  assert.equal(calls.length, 0);
});

test('legacy deletes and webhook writes need confirm: true through MCP', async () => {
  for (const [name, args] of [
    ['delete_webhook', { id: 'w' }],
    ['create_webhook', { name: 'x', url: 'https://example.com', triggers: ['Order'] }],
    ['delete_canned_service', { id: 'cs' }],
    ['remove_canned_service_part', { cannedServiceId: 'cs', itemId: 'p' }],
  ] as const) {
    const listed = (await client.listTools()).tools.find(t => t.name === name)!;
    assert.ok(listed.inputSchema.required?.includes('confirm'), name);
    const refused = await client.callTool({ name, arguments: { ...args } });
    assert.equal(refused.isError, true, name);
    assert.match(text(refused), /confirm: true/, name);
  }
  assert.equal(calls.length, 0);
  replies = [{ body: { success: true } }];
  const ok = await client.callTool({ name: 'remove_canned_service_part', arguments: { cannedServiceId: 'cs', itemId: 'p', confirm: true } });
  assert.notEqual(ok.isError, true, text(ok));
  assert.equal(calls[0].method, 'DELETE');
  assert.equal(calls[0].path, '/v3/canned_service/cs/part/p');
});

test('read and write executors refuse each other\'s routes', async () => {
  const a = await client.callTool({ name: 'get_api_data', arguments: { routeId: 'PUT /order/:id', pathParams: { id: 'o' }, body: {} } });
  const b = await client.callTool({ name: 'execute_api_write', arguments: { routeId: 'GET /order/:id', pathParams: { id: 'o' } } });
  assert.match(text(a), /use execute_api_write/);
  assert.match(text(b), /use get_api_data/);
  assert.equal(calls.length, 0);
});

test('requests that break the documented contract never reach Shopmonkey', async () => {
  const cases: Array<[string, Record<string, unknown>, RegExp]> = [
    ['execute_api_write', { routeId: 'POST /order/:orderId/service/:serviceId/labor', pathParams: { orderId: 'o', serviceId: 's' }, body: { hourz: 2 } }, /"hourz" is not documented/],
    ['execute_api_write', { routeId: 'POST /integration/payment/manual/refund', body: { chargeId: 'c', amountCents: 100, paymentType: 'Cash', recordedDate: '2026-12-14' } }, /"refundReason" is required/],
    ['execute_api_write', { routeId: 'POST /integration/payment/manual/refund', body: { chargeId: 'c', amountCents: 1.5, paymentType: 'Cash', recordedDate: '2026-12-14', refundReason: 'Duplicate' } }, /must be an integer/],
    ['execute_api_write', { routeId: 'POST /integration/payment/manual/refund', body: { chargeId: 'c', amountCents: 100, paymentType: 'Bitcoin', recordedDate: '2026-12-14', refundReason: 'Duplicate' } }, /must be one of/],
    ['execute_api_write', { routeId: 'PATCH /order/:id/:action', pathParams: { id: 'o', action: 'destroy' } }, /must be one of: delete, undelete/],
    ['get_api_data', { routeId: 'GET /order/:id', pathParams: {} }, /"id" is required/],
    ['get_api_data', { routeId: 'GET /order/:id', pathParams: { id: '..' } }, /"id" is required/],
    ['get_api_data', { routeId: 'GET /order/:id', pathParams: { id: 'o', extra: 'x' } }, /"extra" is not part of/],
    ['get_api_data', { routeId: 'GET /order', query: { sneaky: 1 } }, /"sneaky" is not documented/],
    ['get_api_data', { routeId: 'GET /order/:id', pathParams: { id: 'o' }, body: { a: 1 } }, /takes no request body/],
    ['get_api_data', { routeId: 'GET /order/:id/pdf', pathParams: { id: 'o' }, query: { document_type: 'menu' } }, /must be one of/],
    ['get_api_data', { routeId: 'GET /order/:id/pdf', pathParams: { id: 'o' } }, /"document_type" is required/],
    ['get_api_data', { method: 'GET' }, /give routeId, or method and path/],
  ];
  for (const [tool, args, expected] of cases) {
    const result = await client.callTool({ name: tool, arguments: args });
    assert.equal(result.isError, true, JSON.stringify(args));
    assert.match(text(result), expected, JSON.stringify(args));
  }
  assert.equal(calls.length, 0);
});

test('path values are encoded as one segment', async () => {
  await client.callTool({ name: 'get_api_data', arguments: { routeId: 'GET /vehicle/vin/:vin', pathParams: { vin: 'a/b?c' } } });
  assert.equal(calls[0].path, '/v3/vehicle/vin/a%2Fb%3Fc');
});

test('an optional trailing path segment may be left out', async () => {
  const route = ROUTES.find(r => r.path.includes('?'))!;
  const f = fixtureFor(route);
  const optional = route.path.match(/:([A-Za-z_]+)\?/)![1];
  delete f.pathParams[optional];
  const result = await client.callTool({ name: 'get_api_data', arguments: { routeId: route.id, pathParams: f.pathParams } });
  assert.notEqual(result.isError, true, text(result));
  assert.ok(!calls[0].path.includes(':') && !calls[0].path.includes('?'), calls[0].path);
});

test('an uncertain write is never retried; a failed read is', async () => {
  replies = [{ status: 503 }, { status: 200 }];
  const write = await client.callTool({ name: 'execute_api_write', arguments: { routeId: 'PUT /timesheet/:id/note', pathParams: { id: 't' }, body: {} } });
  assert.equal(write.isError, true);
  assert.match(text(write), /uncertain/);
  assert.equal(calls.length, 1);

  calls = [];
  replies = [{ status: 503 }, { body: { success: true, data: [] } }];
  const read = await client.callTool({ name: 'get_api_data', arguments: { routeId: 'POST /purchase_order/search', body: { limit: 1 } } });
  assert.notEqual(read.isError, true, text(read));
  assert.equal(calls.length, 2);
});

test('a write turned away by the rate limiter (429) waits and goes again, because it never ran', async () => {
  replies = [{ status: 429 }, { body: { success: true, data: { id: 'n' } } }];
  const write = await client.callTool({ name: 'execute_api_write', arguments: { routeId: 'PUT /timesheet/:id/note', pathParams: { id: 't' }, body: {} } });
  assert.notEqual(write.isError, true, text(write));
  assert.equal(calls.length, 2);

  calls = [];
  replies = [{ status: 429 }, { status: 429 }, { status: 429 }];
  const refused = await client.callTool({ name: 'execute_api_write', arguments: { routeId: 'PUT /timesheet/:id/note', pathParams: { id: 't' }, body: {} } });
  assert.equal(refused.isError, true);
  assert.match(text(refused), /Rate limited.*was not run/);
  assert.equal(calls.length, 2, 'a write gets one retry, not three');
});

test('a search sent with no arguments goes out with an empty filter, as Shopmonkey requires', async () => {
  replies = [{ body: { success: true, data: [] } }];
  const result = await client.callTool({ name: 'search_inventory_parts', arguments: {} });
  assert.notEqual(result.isError, true, text(result));
  assert.equal(calls[0].method, 'POST');
  assert.deepEqual(calls[0].body, {});

  calls = [];
  replies = [{ body: { success: true } }];
  const write = await client.callTool({ name: 'execute_api_write', arguments: { routeId: 'DELETE /inspection/:id', pathParams: { id: 'i' }, confirm: true } });
  assert.notEqual(write.isError, true, text(write));
  assert.equal(calls[0].body, undefined, 'a write sent without a body still goes out without one');
});

test('a write answered without a payload still reports success', async () => {
  replies = [{ body: { success: true } }];
  const result = await client.callTool({ name: 'execute_api_write', arguments: { routeId: 'DELETE /inspection/:id', pathParams: { id: 'i' }, confirm: true } });
  assert.notEqual(result.isError, true, text(result));
  assert.equal(JSON.parse(text(result)).data, null);
});

test('documents come back as base64 files', async () => {
  replies = [{ raw: '%PDF-1.7 fixture', contentType: 'application/pdf' }];
  const result = await client.callTool({ name: 'get_order_pdf', arguments: { id: 'o', query: { document_type: 'invoice' } } });
  assert.notEqual(result.isError, true, text(result));
  const out = JSON.parse(text(result));
  assert.equal(out.data.contentType, 'application/pdf');
  assert.equal(Buffer.from(out.data.base64, 'base64').toString(), '%PDF-1.7 fixture');
  assert.equal(calls[0].query.get('document_type'), 'invoice');
});

for (const [name, routeId] of NAMED_ROUTES) {
  test(`named tool ${name} -> ${routeId}`, async () => {
    const route = findRoute({ routeId });
    assert.ok(route, `${routeId} is in the catalog`);
    const listed = (await client.listTools()).tools.find(t => t.name === name);
    assert.ok(listed, `${name} is listed`);
    assert.equal(listed.annotations?.readOnlyHint, routeAccess(route) === 'read', 'read/write classification follows the route');
    const f = fixtureFor(route);
    const args: Record<string, unknown> = { ...f.pathParams };
    if (Object.keys(f.query).length) args.query = f.query;
    if (f.body !== undefined) args.body = f.body;
    if ((listed.inputSchema.properties ?? {}).confirm) args.confirm = true;
    const result = await client.callTool({ name, arguments: args });
    assert.notEqual(result.isError, true, text(result));
    assert.equal(calls[0].method, route.method);
    assert.equal(calls[0].path, f.expectedPath);
    assert.deepEqual(calls[0].body, f.body);
  });
}

test('named tools reject arguments outside their contract', async () => {
  const result = await client.callTool({ name: 'clock_out', arguments: { id: 't', userId: 'u' } });
  assert.equal(result.isError, true);
  assert.match(text(result), /clock_out has no argument "userId" \(allowed: /);
  assert.equal(calls.length, 0);
});

test('the compact profile drops named route tools but keeps full coverage', async () => {
  process.env.SHOPMONKEY_TOOL_PROFILE = 'compact';
  const names = (await client.listTools()).tools.map(t => t.name);
  for (const [name] of NAMED_ROUTES) assert.ok(!names.includes(name), name);
  for (const n of ['search_api_routes', 'get_api_route', 'get_api_data', 'execute_api_write']) assert.ok(names.includes(n), n);
});

test('every tool name is unique and every listed tool has a handler', async () => {
  const tools = (await client.listTools()).tools;
  assert.equal(new Set(tools.map(t => t.name)).size, tools.length);
  for (const t of tools) {
    const r = await client.callTool({ name: t.name, arguments: {} });
    assert.doesNotMatch(text(r), /Unknown tool/, t.name);
  }
});

test('deletions, money and customer messages need confirm: true', async () => {
  const needs: Array<[string, Record<string, unknown>]> = [
    ['execute_api_write', { routeId: 'DELETE /inspection/:id', pathParams: { id: 'i' } }],
    ['execute_api_write', { routeId: 'PATCH /order/:id/:action', pathParams: { id: 'o', action: 'delete' } }],
    ['execute_api_write', { routeId: 'POST /integration/payment/manual/charge', body: {} }],
    ['send_message', { body: fixtureFor(findRoute({ routeId: 'POST /message' })!).body }],
    ['delete_payment', { id: 'p' }],
    ['remove_service_part', { orderId: 'o', serviceId: 's', id: 'p' }],
  ];
  for (const [tool, args] of needs) {
    const result = await client.callTool({ name: tool, arguments: args });
    assert.equal(result.isError, true, tool);
    assert.match(text(result), /confirm: true/, tool);
  }
  assert.equal(calls.length, 0);
  const notify = await client.callTool({ name: 'execute_api_write', arguments: { routeId: 'PUT /appointment/:id', pathParams: { id: 'a' }, body: { sendRescheduleConfirmation: true } } });
  assert.match(text(notify), /confirm: true/);
  const hook = await client.callTool({ name: 'execute_api_write', arguments: { routeId: 'POST /webhook', body: { name: 'x', url: 'https://example.com', triggers: [] } } });
  assert.match(text(hook), /confirm: true/);
  assert.equal(calls.length, 0);
  // Whether Shopmonkey notifies by default is undocumented, so even a write without notify flags is confirmed.
  const quiet = await client.callTool({ name: 'execute_api_write', arguments: { routeId: 'PUT /appointment/:id', pathParams: { id: 'a' }, body: { sendRescheduleConfirmation: false } } });
  assert.match(text(quiet), /confirm: true/);
  const legacyBooking = await client.callTool({ name: 'create_appointment', arguments: { customerId: 'c', startDate: '2026-12-15T10:00:00-06:00' } });
  assert.match(text(legacyBooking), /confirm: true/);
  assert.equal(calls.length, 0);
  const restore = await client.callTool({ name: 'execute_api_write', arguments: { routeId: 'PATCH /order/:id/:action', pathParams: { id: 'o', action: 'undelete' } } });
  assert.notEqual(restore.isError, true, text(restore));
  const ordinary = await client.callTool({ name: 'move_order', arguments: { id: 'o', body: fixtureFor(findRoute({ routeId: 'PUT /order/:id/move' })!).body } });
  assert.notEqual(ordinary.isError, true, text(ordinary));
});

test('with a configured scope, reads withhold records from another company or location; writes report them', async () => {
  process.env.SHOPMONKEY_COMPANY_ID = 'c1';
  process.env.SHOPMONKEY_LOCATION_ID = 'l1';
  try {
    replies = [{ body: { success: true, data: [
      { id: 'a', companyId: 'c1', locationId: 'l1' },
      { id: 'b', companyId: 'c1', locationId: 'l2' },
      { id: 'c', companyId: 'c1', locationId: 'l1', items: [{ id: 'c1-line', locationId: 'l9' }] },
    ] } }];
    const list = JSON.parse(text(await client.callTool({ name: 'get_api_data', arguments: { routeId: 'GET /vendor' } })));
    assert.deepEqual(list.data.map((r: { id: string }) => r.id), ['a']);
    assert.equal(list.scope.withheldRows, 2);

    replies = [{ body: { success: true, data: { id: 'v', companyId: 'c2' } } }];
    const foreign = await client.callTool({ name: 'get_api_data', arguments: { routeId: 'GET /vendor/:id', pathParams: { id: 'v' } } });
    assert.equal(foreign.isError, true);
    assert.match(text(foreign), /outside the configured/);
    assert.doesNotMatch(text(foreign), /"id"/);

    replies = [{ body: { success: true, data: { id: 'v', companyId: 'c1', locationId: 'l1' } } }];
    const own = await client.callTool({ name: 'get_api_data', arguments: { routeId: 'GET /vendor/:id', pathParams: { id: 'v' } } });
    assert.notEqual(own.isError, true, text(own));

    replies = [{ body: { success: true, data: { id: 't', locationId: 'l2' } } }];
    const write = JSON.parse(text(await client.callTool({ name: 'update_timesheet_note', arguments: { id: 't', body: { note: 'x' } } })));
    assert.equal(write.executed, true);
    assert.match(write.scopeWarning, /location l2/);
  } finally {
    delete process.env.SHOPMONKEY_COMPANY_ID;
    delete process.env.SHOPMONKEY_LOCATION_ID;
  }
});

test('retry safety follows the documented route, not the path text', async () => {
  // POST /tax_config/order/:orderId is a write even when the order id is "search".
  replies = [{ status: 503 }, { status: 200 }];
  const taxRoute = findRoute({ routeId: 'POST /tax_config/order/:orderId' })!;
  const write = await client.callTool({ name: 'execute_api_write', arguments: { routeId: taxRoute.id, pathParams: { orderId: 'search' }, query: fixtureFor(taxRoute).query, body: fixtureFor(taxRoute).body } });
  assert.equal(write.isError, true);
  assert.match(text(write), /uncertain/);
  assert.equal(calls.length, 1);
});

test('catalog parsing keeps known contracts intact', () => {
  const refund = findRoute({ routeId: 'POST /integration/payment/manual/refund' })!;
  const byName = new Map(refund.body!.fields.map(f => [f.name, f]));
  assert.equal(byName.get('chargeId')?.required, true);
  assert.equal(byName.get('amountCents')?.type, 'integer');
  assert.deepEqual(byName.get('refundReason')?.enum, ['Duplicate', 'Fraudulent', 'RequestedByCustomer']);
  assert.deepEqual(findRoute({ routeId: 'PATCH /order/:id/:action' })!.pathParams.find(p => p.name === 'action')?.enum, ['delete', 'undelete']);
  const pdf = findRoute({ routeId: 'GET /order/:id/pdf' })!.query.find(q => q.name === 'document_type')!;
  assert.equal(pdf.required, true);
  assert.ok(pdf.enum?.includes('invoice'));
  assert.equal(findRoute({ routeId: 'POST /canned_service/:id/fee' })!.body!.fields.find(f => f.name === 'name')?.required, true);
  assert.equal(ROUTES.filter(r => r.body && r.body.fields.length === 0).length, 12);
});

test('hand-written tools call only documented routes (two known exceptions)', () => {
  const allowedUndocumented = new Set(['GET /location', 'GET /webhook']);
  const call = /(?:shopmonkeyRequest(?:WithMeta)?(?:<[^>]*>)?\(\s*'([A-Z]+)',\s*[`']([^`']+)[`']|fetchAllRecords(Post)?(?:<[^>]*>)?\(\s*'([^']+)')/g;
  const seen: string[] = [];
  for (const file of readdirSync(join(SRC, 'tools')).filter(f => f.endsWith('.ts'))) {
    const source = readFileSync(join(SRC, 'tools', file), 'utf8');
    for (const m of source.matchAll(call)) {
      const method = m[1] ?? (m[3] ? 'POST' : 'GET');
      const path = (m[2] ?? m[4]).replace(/\$\{[^}]+\}/g, 'x');
      const key = `${method} ${path}`;
      seen.push(key);
      if (allowedUndocumented.has(key)) continue;
      assert.ok(matchRoute(method, path), `${file}: ${key} is not a documented Shopmonkey route`);
    }
  }
  // The scoped read tools build their paths from a spec table: GET <path> and, for detail tools, GET <path>/:id.
  const scoped = readFileSync(join(SRC, 'tools', 'scoped-api.ts'), 'utf8');
  for (const m of scoped.matchAll(/\{name:'[a-z_]+',path:'([^']+)'([^}]*)\}/g)) {
    const path = m[2].includes('detail:true') ? `${m[1]}/x` : m[1];
    seen.push(`GET ${path}`);
    assert.ok(matchRoute('GET', path), `scoped-api.ts: GET ${path} is not a documented Shopmonkey route`);
  }
  assert.ok(seen.length >= 77, `scanned ${seen.length} call sites`);
});

test('docs/CAPABILITIES.md documents every tool the server can list', async () => {
  process.env.SHOPMONKEY_COMPANY_ID = 'c';
  process.env.SHOPMONKEY_LOCATION_ID = 'l';
  try {
    const capabilities = readFileSync(join(SRC, '..', 'docs', 'CAPABILITIES.md'), 'utf8');
    const tools = (await client.listTools()).tools.map(t => t.name);
    assert.equal(tools.length, 172);
    const missing = tools.filter(name => !capabilities.includes('`' + name + '`'));
    assert.deepEqual(missing, []);
  } finally {
    delete process.env.SHOPMONKEY_COMPANY_ID;
    delete process.env.SHOPMONKEY_LOCATION_ID;
  }
});

test('list query values go out as repeated keys, as the live API expects', async () => {
  process.env.MCP_ENABLE_WRITES = 'false';
  replies = [{ body: { success: true, data: [] } }];
  const result = await client.callTool({ name: 'get_api_data', arguments: { routeId: 'GET /purchase_order/cart/order', query: { orderId: 'o', provider: ['PartsTech', 'Nexpart'] } } });
  assert.notEqual(result.isError, true, text(result));
  assert.deepEqual(calls[0].query.getAll('provider'), ['PartsTech', 'Nexpart']);
  assert.equal(calls[0].query.get('orderId'), 'o');
});

test('facts verified live are returned with the route contract and in workflow tool descriptions', async () => {
  const spec = JSON.parse(text(await client.callTool({ name: 'get_api_route', arguments: { routeId: 'GET /vehicle/years/:region/:vehicleGroup' } })));
  assert.match(spec.liveNote, /LightDuty/);
  const charge = JSON.parse(text(await client.callTool({ name: 'get_api_route', arguments: { routeId: 'POST /integration/payment/manual/charge' } })));
  assert.match(charge.liveNote, /provider: "Manual"/);
  const clockIn = (await client.listTools()).tools.find(t => t.name === 'clock_in')!;
  assert.match(clockIn.description ?? '', /data\.current/);
});

test('VIN validation and SKU checks answered with success alone come back as answers, not as failed reads', async () => {
  replies = [{ body: { success: true } }];
  const vin = await client.callTool({ name: 'get_api_data', arguments: { routeId: 'GET /vehicle/vin/:vin', pathParams: { vin: '1FTFW1ET0BFC12345' } } });
  assert.notEqual(vin.isError, true, text(vin));
  assert.match(text(vin), /accepted the VIN/);

  replies = [{ body: { success: true } }];
  const plate = await client.callTool({ name: 'get_api_data', arguments: { routeId: 'GET /vehicle/license_plate/:region/:plate', pathParams: { region: 'US', plate: 'TEST123' } } });
  assert.notEqual(plate.isError, true, text(plate));
  assert.match(text(plate), /accepted the plate/);

  replies = [{ body: { success: true } }];
  const sku = await client.callTool({ name: 'get_api_data', arguments: { routeId: 'POST /inventory_part/sku_exists', body: { sku: 'NOPE' } } });
  assert.notEqual(sku.isError, true, text(sku));
  assert.match(text(sku), /no inventory part, active or soft-deleted/);

  replies = [{ body: { success: true } }];
  const tire = await client.callTool({ name: 'get_api_data', arguments: { routeId: 'POST /inventory_tire/sku_exists', body: { sku: 'NOPE' } } });
  assert.match(text(tire), /no inventory tire/);

  replies = [{ body: { success: true, data: { id: 'p', name: 'Filter', deleted: false } } }];
  const match = await client.callTool({ name: 'get_api_data', arguments: { routeId: 'POST /inventory_part/sku_exists', body: { sku: 'F1' } } });
  assert.doesNotMatch(text(match), /meaning/, 'a match carries no empty-answer meaning');

  replies = [{ body: { success: true } }];
  const other = await client.callTool({ name: 'get_api_data', arguments: { routeId: 'GET /order/:id', pathParams: { id: 'o' } } });
  assert.equal(other.isError, true, 'any other read with no data still fails');
});

test('orderby given as an object goes out as the JSON Shopmonkey parses (text is refused there, live 2026-12-15)', async () => {
  replies = [{ body: { success: true, data: [], meta: { total: 0, hasMore: false } } }];
  const r = await client.callTool({ name: 'get_api_data', arguments: { routeId: 'GET /order', query: { limit: 1, orderby: { createdDate: 'desc' } } } });
  assert.notEqual(r.isError, true, text(r));
  assert.equal(calls[0].query.get('orderby'), '{"createdDate":"desc"}');
  const tool = (await client.listTools()).tools.find(t => t.name === 'get_api_data')!;
  assert.match(JSON.stringify(tool.inputSchema), /orderby \{\\"createdDate\\": \\"desc\\"\}/);
  const note = JSON.parse(text(await client.callTool({ name: 'get_api_route', arguments: { routeId: 'GET /workflow/core_charge' } })));
  assert.match(note.liveNote, /Unsupported filter key/);
});

test('web-app routes: returns and PO details reach Shopmonkey, other fields are refused, and search lists them only on request', async () => {
  replies = [{ body: { success: true, data: { id: 'r1', status: 'Refunded' } } }];
  const r = await client.callTool({ name: 'update_part_return', arguments: { id: 'r1', body: { status: 'Refunded', creditInvoiceNumber: 'CM-1', creditMethod: 'Card', refundedDate: '2026-12-15' } } });
  assert.notEqual(r.isError, true, text(r));
  assert.equal(calls[0].method, 'PUT');
  assert.equal(calls[0].path, '/v3/part_return/r1');
  assert.deepEqual(calls[0].body, { status: 'Refunded', creditInvoiceNumber: 'CM-1', creditMethod: 'Card', refundedDate: '2026-12-15' });

  calls = [];
  const bad = await client.callTool({ name: 'execute_api_write', arguments: { routeId: 'PUT /purchase_order/:id', pathParams: { id: 'p1' }, body: { status: 'Received' } } });
  assert.equal(bad.isError, true);
  assert.equal(calls.length, 0, 'a PO status change never reaches Shopmonkey');

  replies = [{ body: { success: true, data: { id: 'p1', invoiceNumber: 'INV-9' } } }];
  const po = await client.callTool({ name: 'update_purchase_order', arguments: { id: 'p1', body: { invoiceNumber: 'INV-9' } } });
  assert.notEqual(po.isError, true, text(po));
  assert.deepEqual(calls[0].body, { invoiceNumber: 'INV-9' });

  const plain = JSON.parse(text(await client.callTool({ name: 'search_api_routes', arguments: { text: 'part_return' } })));
  assert.ok(plain.routes.every((x: { routeId: string }) => x.routeId !== 'PUT /part_return/:id'));
  const withApp = JSON.parse(text(await client.callTool({ name: 'search_api_routes', arguments: { text: 'part_return', includeWebApp: true } })));
  const hit = withApp.routes.find((x: { routeId: string }) => x.routeId === 'PUT /part_return/:id');
  assert.match(hit.source, /webapp/);
  assert.equal(withApp.catalog.routes, 390, 'the documented count is unchanged');
});

test('include goes out in bracket form, internal notes need no confirm, and web-app routes refuse nulls and empty changes', async () => {
  replies = [{ body: { success: true, data: [], meta: { total: 0, hasMore: false } } }];
  const r = await client.callTool({ name: 'get_api_data', arguments: { routeId: 'GET /order', query: { limit: 1, include: { services: { labors: true, parts: true }, vehicle: true } } } });
  assert.notEqual(r.isError, true, text(r));
  assert.equal(calls[0].query.get('include[services][labors]'), 'true');
  assert.equal(calls[0].query.get('include[services][parts]'), 'true');
  assert.equal(calls[0].query.get('include[vehicle]'), 'true');
  assert.equal(calls[0].query.get('include'), null);

  calls = [];
  replies = [{ body: { success: true, data: [], meta: { total: 0, hasMore: false } } }];
  await client.callTool({ name: 'get_api_data', arguments: { routeId: 'GET /order', query: { limit: 1, include: {} } } });
  assert.equal(calls[0].query.get('include'), 'null');

  calls = [];
  const odd = await client.callTool({ name: 'get_api_data', arguments: { routeId: 'GET /order', query: { include: { 'a]b': true } } } });
  assert.equal(odd.isError, true);
  assert.equal(calls.length, 0);

  replies = [{ body: { success: true, data: { id: 'm1', internal: true } } }];
  const note = await client.callTool({ name: 'add_internal_note', arguments: { body: { orderId: 'o1', text: '🤖 AI | test' } } });
  assert.notEqual(note.isError, true, text(note));
  assert.equal(calls[0].method, 'POST');
  assert.equal(calls[0].path, '/v3/message/internal');

  calls = [];
  const nul = await client.callTool({ name: 'update_part_return', arguments: { id: 'r1', body: { status: null } } });
  assert.equal(nul.isError, true);
  assert.match(text(nul), /cannot be null/);
  const empty = await client.callTool({ name: 'update_purchase_order', arguments: { id: 'p1', body: {} } });
  assert.equal(empty.isError, true);
  assert.match(text(empty), /at least one field/);
  const renames = await client.callTool({ name: 'update_purchase_order', arguments: { id: 'p1', body: { externalNumber: 'BT1' } } });
  assert.equal(renames.isError, true, 'externalNumber renames the PO in Shopmonkey, so it is refused');
  assert.equal(calls.length, 0);

  replies = [{ body: { success: true, data: [], meta: { total: 0, hasMore: false } } }];
  await client.callTool({ name: 'get_api_data', arguments: { routeId: 'GET /order', query: { limit: 1, include: { services: { include: { labors: true } } } } } });
  assert.equal(calls[0].query.get('include[services][include][labors]'), 'true', 'the nested shape the web app sends');
  assert.equal(calls[0].query.get('include'), null, 'no JSON copy of include leaks out');
});

// ── The web app's own routes, from the census of its code ──────────────────

test('census: every app-only route is either usable or refused, none shadows a documented or curated route', () => {
  assert.ok(WEBAPP_CENSUS.length >= 600, `${WEBAPP_CENSUS.length} census routes`);
  assert.ok(Object.keys(WEBAPP_NEVER).length >= 100, `${Object.keys(WEBAPP_NEVER).length} never routes`);
  const ids = new Set<string>();
  for (const r of WEBAPP_CENSUS) {
    assert.ok(!ids.has(r.id), `duplicate ${r.id}`);
    ids.add(r.id);
    assert.equal(r.source, 'webapp-census');
    assert.equal(r.id, `${r.method} ${r.path}`);
    assert.equal(WEBAPP_NEVER[r.id], undefined, `${r.id} is both usable and never`);
    assert.doesNotMatch(r.path, /^\/auth(\/|$)|^\/onboard(\/|$)/, `${r.id} should be refused`);
    assert.equal(findRoute({ routeId: r.id }), r, `${r.id} resolves to itself`);
    // A write needs confirm whatever its path; a read never does.
    assert.equal(needsConfirmation(r, Object.fromEntries(r.pathParams.map(p => [p.name, 'x']))), routeAccess(r) === 'write', r.id);
  }
  for (const d of ROUTES) assert.equal(findRoute({ routeId: d.id }), d, `documented ${d.id} still wins`);
  for (const id of ['GET /auth/api_key', 'POST /auth/login', 'POST /integration/payment/payout', 'POST /order_shared/:id/authorization', 'POST /user/password']) {
    assert.ok(neverReason({ routeId: id }), id);
  }
  assert.ok(neverReason({ method: 'post', path: '/v3/integration/payment/payout' }), 'by method and path');
  assert.ok(neverReason({ routeId: '', method: 'POST', path: '/user/password' }), 'an empty routeId falls back to method and path');
  // Exports, PDFs, validations, audiences and previews are writes behind confirm, not reads.
  for (const r of WEBAPP_CENSUS.filter(x => x.method === 'POST' && routeAccess(x) === 'read')) {
    assert.doesNotMatch(`${r.path} ${r.title}`, /\/(export|pdf|validation|audience|preview)$|^export\b|file download|validat|audience|preview|print|\/async/i, r.id);
  }
});

test('census: no usable route has a customer-portal segment (shared, *_shared or shared_*)', () => {
  // Read segment by segment, not with the generator's own pattern, so a gap in that pattern cannot hide here.
  const portal = (segment: string) => segment === 'shared' || segment.endsWith('_shared') || segment.startsWith('shared_') || segment.includes('_shared_');
  for (const r of WEBAPP_CENSUS) {
    assert.ok(!r.path.split('/').some(portal), `${r.id} is the customer's side and must be refused`);
  }
  // The routes that start with shared_ were usable until 4.1.0.
  for (const id of [
    'GET /shared_appointment/:id', 'POST /shared_appointment/:id/availability', 'GET /shared_canned_service/bookable',
    'GET /integration/shared_payment/:id/pdf', 'POST /integration/shared_payment/:id/email',
  ]) {
    assert.match(neverReason({ routeId: id }) ?? '', /customer portal/, id);
    assert.equal(WEBAPP_CENSUS.find(r => r.id === id), undefined, id);
  }
  for (const id of ['GET /order_shared/:publicId', 'GET /shared/customer/:id', 'GET /location/:id/shared']) {
    assert.ok(neverReason({ routeId: id }), id);
  }
});

test('census rules: staff MFA and data-load tools are never, a vendor order waits for a yes, new reads stay reads', () => {
  for (const id of ['GET /internal/mfa/:id/settings', 'POST /internal/mfa/:id/settings', 'POST /internal/mfa/:id/lockout', 'DELETE /internal/mfa/:id/lockout', 'DELETE /internal/mfa/:id/factor', 'POST /internal/vcdb/load']) {
    assert.match(WEBAPP_NEVER[id] ?? '', /never automate/, id);
    assert.ok(neverReason({ routeId: id }), id);
  }
  const turn14 = findRoute({ routeId: 'POST /integration/turn14/purchase_order' });
  assert.ok(turn14, 'the Turn14 purchase order route is in the census');
  assert.equal(routeAccess(turn14!), 'write');
  assert.equal(turn14!.gate, 'places a real order with a parts vendor');
  assert.equal(needsConfirmation(turn14!, {}), true);
  for (const id of ['POST /hq_statement/search', 'GET /reputation/:locationId/review']) {
    assert.equal(routeAccess(findRoute({ routeId: id })!), 'read', id);
  }
  // /internal/ is Shopmonkey's own staff and import tooling; only the app's config and per-user store stay usable.
  for (const id of ['GET /internal/github/pull_request', 'GET /internal/hitch/import/template']) {
    assert.ok(neverReason({ routeId: id }), id);
  }
  for (const r of WEBAPP_CENSUS.filter(x => x.path.startsWith('/internal/'))) {
    assert.match(r.path, /^\/internal\/app\//, `${r.id} should be refused`);
  }
  // A report route the app also exports is classed by its export label, whatever the hash seed of the census run.
  for (const id of ['POST /report/sales', 'POST /report/technicians/summary', 'POST /report/technicians/services']) {
    assert.equal(routeAccess(findRoute({ routeId: id })!), 'write', id);
  }
});

test('a documented never route is refused however it is spelled, and an empty routeId is refused', async () => {
  for (const args of [
    { routeId: 'POST /user/password' },
    { method: 'post', path: '/v3/user/password/' },
  ]) {
    const r = await client.callTool({ name: 'execute_api_write', arguments: { ...args, body: { password: 'x' }, confirm: true } });
    assert.equal(r.isError, true, JSON.stringify(args));
    assert.match(text(r), /never called by an agent/);
  }
  const empty = await client.callTool({ name: 'execute_api_write', arguments: { routeId: '', method: 'POST', path: '/user/password', body: { password: 'x' }, confirm: true } });
  assert.equal(empty.isError, true);
  assert.equal(calls.length, 0, 'nothing reached Shopmonkey');
});

test('census: a read passes any plainly named query through, a write is gated, a never route sends nothing', async () => {
  const route = WEBAPP_CENSUS.find(r => r.id === 'POST /report/sales_by_line_item_category/chart');
  assert.ok(route, 'POST /report/sales_by_line_item_category/chart is in the census');
  assert.equal(routeAccess(route!), 'read');

  replies = [{ body: { success: true, data: [{ id: 'c1', enabled: true }] } }];
  const r = await client.callTool({ name: 'get_api_data', arguments: { routeId: 'GET /chatbot', query: { limit: 5, where: { enabled: true }, include: { settings: true } } } });
  assert.notEqual(r.isError, true, text(r));
  assert.equal(calls[0].path, '/v3/chatbot');
  assert.equal(calls[0].query.get('limit'), '5');
  assert.equal(calls[0].query.get('where'), '{"enabled":true}');
  assert.equal(calls[0].query.get('include[settings]'), 'true');
  const out = JSON.parse(text(r));
  assert.match(out.route.source, /webapp-census/);

  calls = [];
  const odd = await client.callTool({ name: 'get_api_data', arguments: { routeId: 'GET /chatbot', query: { 'bad key': 1 } } });
  assert.equal(odd.isError, true);
  assert.equal(calls.length, 0);

  replies = [{ body: { success: true, data: { rows: [] } } }];
  const report = await client.callTool({ name: 'get_api_data', arguments: { routeId: 'POST /report/sales_by_line_item_category/chart', body: { startDate: '2026-12-01', endDate: '2026-12-14' } } });
  assert.notEqual(report.isError, true, text(report));
  assert.equal(calls[0].method, 'POST');
  assert.deepEqual(calls[0].body, { startDate: '2026-12-01', endDate: '2026-12-14' });

  calls = [];
  const write = WEBAPP_CENSUS.find(r => routeAccess(r) === 'write' && r.method === 'PUT' && r.pathParams.length === 0)!;
  const gated = await client.callTool({ name: 'execute_api_write', arguments: { routeId: write.id, body: { a: 1 } } });
  assert.equal(gated.isError, true);
  assert.match(text(gated), /Confirm with the owner/);
  assert.equal(calls.length, 0);
  replies = [{ body: { success: true, data: {} } }];
  const sent = await client.callTool({ name: 'execute_api_write', arguments: { routeId: write.id, body: { a: 1 }, confirm: true } });
  assert.notEqual(sent.isError, true, text(sent));
  assert.equal(calls[0].method, 'PUT');

  calls = [];
  const never = await client.callTool({ name: 'execute_api_write', arguments: { routeId: 'POST /integration/payment/payout', body: {}, confirm: true } });
  assert.equal(never.isError, true);
  assert.match(text(never), /never called by an agent: moves money out/);
  assert.equal(calls.length, 0);

  const spec = JSON.parse(text(await client.callTool({ name: 'get_api_route', arguments: { routeId: 'GET /chatbot' } })));
  assert.equal(spec.callWith, 'get_api_data');
  assert.ok(['high', 'medium'].includes(spec.certainty));
  const listed = JSON.parse(text(await client.callTool({ name: 'search_api_routes', arguments: { text: 'report sales', includeWebApp: true, limit: 400 } })));
  assert.ok(listed.routes.some((x: { routeId: string }) => x.routeId === 'POST /report/sales_by_line_item_category/chart'));
});

test('user and role writes need confirm (who can do what is the owner\'s call)', () => {
  for (const id of ['POST /user', 'PUT /user/:id', 'PUT /user/:userId/role', 'POST /role', 'PUT /role/:id']) {
    const route = findRoute({ routeId: id });
    assert.ok(route, id);
    assert.equal(needsConfirmation(route!, { id: 'x', userId: 'x' }), true, id);
  }
  assert.equal(needsConfirmation(findRoute({ routeId: 'GET /user/me' })!), false);
});
