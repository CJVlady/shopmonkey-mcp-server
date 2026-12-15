// Receiving a purchase order and running part/core returns, through an MCP client against a mocked Shopmonkey API.
// The PO fixture has the shape Shopmonkey answers GET /v3/purchase_order/:id with (lines embedded, nested objects).
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import { createServer } from '../server.js';
import { resetJournal } from '../journal.js';
import { findRoute, needsConfirmation } from '../catalog/index.js';
import { planReceive } from '../tools/purchasing.js';

const originalFetch = globalThis.fetch;
type Call = { method: string; path: string; body?: unknown };
let calls: Call[] = [];
let replies: Array<{ status?: number; body?: unknown }> = [];
let client: Client;
let server: ReturnType<typeof createServer>;

before(async () => {
  process.env.SHOPMONKEY_API_KEY = 'fixture-only';
  delete process.env.SHOPMONKEY_LOCATION_ID;
  delete process.env.SHOPMONKEY_COMPANY_ID;
  delete process.env.SHOPMONKEY_TOOL_PROFILE;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    calls.push({ method: init?.method ?? 'GET', path: url.pathname, body: init?.body ? JSON.parse(String(init.body)) : undefined });
    const reply = replies.shift() ?? {};
    return new Response(JSON.stringify(reply.body ?? { success: true, data: {} }), {
      status: reply.status ?? 200, headers: { 'Content-Type': 'application/json', 'Retry-After': '0' },
    });
  }) as typeof fetch;
  server = createServer();
  client = new Client({ name: 'purchasing-fixture', version: '1' });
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
});

const text = (r: Awaited<ReturnType<Client['callTool']>>) => (r.content as Array<{ text: string }>)[0].text;
const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;

function po(overrides: Record<string, unknown> = {}) {
  return {
    id: 'po1', number: 'BT-77', externalNumber: 'BT-77', status: 'Ordered', provider: null, vendorId: 'v1', orderId: 'o1',
    invoiceNumber: 'INV-OLD', note: '🤖 AI | ordered by phone | Dec 15 CT', customGst: false, customHst: false, customPst: false, customTax: false,
    totalCostCents: 4500, companyId: 'c1', locationId: 'l1', updatedDate: '2026-12-15T20:00:00.000Z',
    meta: { platform: 'web', userId: 'u1' }, vendor: { name: 'Parts Authority / IMC' }, order: { number: '5800' },
    fees: [{ id: 'f1', name: 'Core charge', amountCents: 2200, kind: 'CoreCharge', purchaseOrderPartId: 'pl1' }],
    parts: [
      { id: 'pl1', name: 'Alternator', number: 'ALT-1', quantity: 2, receivedQuantity: 0, returnedQuantity: 0, costCents: 1500, status: 'Ordered',
        inventoryPartId: null, part: { id: 'op1', serviceId: 's1' }, meta: { platform: 'web' }, providerData: null, taxable: true },
      { id: 'pl2', name: 'Belt', number: 'B-7', quantity: 1, receivedQuantity: 0, returnedQuantity: 0, costCents: 1500, status: 'Ordered',
        inventoryPartId: 'inv9', part: { id: 'op2', serviceId: 's1' }, meta: { platform: 'web' }, providerData: { x: 1 }, taxable: false },
    ],
    tires: [
      { id: 'tl1', name: 'Tire 205/55R16', number: 'T-1', quantity: 4, receivedQuantity: 1, returnedQuantity: 0, costCents: 0, status: 'Ordered', tire: { id: 'ot1', serviceId: 's1' } },
    ],
    ...overrides,
  };
}
const read = (record: unknown) => ({ body: { success: true, data: record } });

test('a full receive saves the PO form whole: named lines change, everything else goes back exactly as read', async () => {
  const before = po();
  const echoed = clone(before);
  echoed.parts.forEach(p => { p.receivedQuantity = p.quantity; });
  echoed.tires.forEach(t => { t.receivedQuantity = t.quantity; });
  echoed.status = 'Fulfilled';
  echoed.invoiceNumber = 'INV-55';
  // pl2 is linked to inventory part inv9: its stock is read before and after the save.
  replies = [read(before), read({ id: 'inv9', quantity: 3, averageCostCents: 1500 }), read(echoed), read({ id: 'inv9', quantity: 4, averageCostCents: 1500 })];
  const r = await client.callTool({ name: 'receive_purchase_order', arguments: {
    id: 'po1', invoiceNumber: 'INV-55',
    lines: [{ lineId: 'pl1', receivedQuantity: 2 }, { lineId: 'pl2', receivedQuantity: 1 }, { lineId: 'tl1', receivedQuantity: 4 }],
  } });
  assert.notEqual(r.isError, true, text(r));
  assert.deepEqual(calls.map(c => `${c.method} ${c.path}`), ['GET /v3/purchase_order/po1', 'GET /v3/inventory_part/inv9', 'PUT /v3/purchase_order/po1', 'GET /v3/inventory_part/inv9']);
  const body = calls.find(c => c.method === 'PUT')!.body as Record<string, unknown>;
  // The app's form keys, minus externalNumber (it renames the PO) and the nulls (a PUT keeps what it is not sent).
  assert.deepEqual(Object.keys(body).sort(), ['customGst', 'customHst', 'customPst', 'customTax', 'fees', 'invoiceNumber', 'note', 'orderId', 'parts', 'status', 'tires', 'vendorId']);
  assert.equal(body.status, 'Fulfilled');
  assert.ok(!('externalNumber' in body) && !('number' in body), 'the PO number fields are never sent, even when set');
  assert.equal(body.invoiceNumber, 'INV-55');
  assert.equal(body.note, before.note, 'the note goes back byte for byte');
  assert.deepEqual(body.fees, before.fees);
  for (const [i, line] of (body.parts as Array<Record<string, unknown>>).entries()) {
    const { receivedQuantity, ...rest } = line;
    const { receivedQuantity: was, ...restBefore } = before.parts[i] as Record<string, unknown>;
    assert.deepEqual(rest, restBefore, `part line ${i}: only receivedQuantity changes`);
    assert.equal(receivedQuantity, before.parts[i].quantity);
    assert.equal(was, 0);
  }
  const out = JSON.parse(text(r));
  assert.equal(out.executed, true);
  assert.equal(out.statusBefore, 'Ordered');
  assert.equal(out.statusAfter, 'Fulfilled');
  assert.equal(out.verified, true, JSON.stringify(out.differences));
  assert.equal(out.received.length, 3);
  assert.deepEqual(out.stock.map((x: Record<string, unknown>) => [x.inventoryId, x.expectedChange, x.actualChange]), [['inv9', 1, 1]]);
});

test('a linked line whose stock does not rise by what was received is not verified', async () => {
  const before = po();
  const echoed = clone(before);
  echoed.parts[1].receivedQuantity = 1;
  echoed.status = 'Received';
  replies = [read(before), read({ id: 'inv9', quantity: 3 }), read(echoed), read({ id: 'inv9', quantity: 3 })];
  const out = JSON.parse(text(await client.callTool({ name: 'receive_purchase_order', arguments: { id: 'po1', lines: [{ lineId: 'pl2', receivedQuantity: 1 }] } })));
  assert.equal(out.executed, true);
  assert.equal(out.verified, false);
  assert.match(out.differences.join(' '), /inventory part inv9: quantity moved 0, expected 1/);
});

test('stock that cannot be read after the save leaves the receive unverified', async () => {
  const before = po();
  const echoed = clone(before);
  echoed.parts[1].receivedQuantity = 1;
  echoed.status = 'Received';
  replies = [read(before), read({ id: 'inv9', quantity: 3 }), read(echoed), { status: 404, body: { success: false, message: 'not found' } }];
  const out = JSON.parse(text(await client.callTool({ name: 'receive_purchase_order', arguments: { id: 'po1', lines: [{ lineId: 'pl2', receivedQuantity: 1 }] } })));
  assert.equal(out.verified, false);
  assert.match(out.differences.join(' '), /inventory part inv9: stock after the save could not be read/);
});

test('two lines on one inventory part are checked as one: the stock must rise by both', async () => {
  const shared = po({ parts: [{ ...po().parts[0], inventoryPartId: 'inv9' }, po().parts[1]] });
  const echoed = clone(shared);
  echoed.parts[0].receivedQuantity = 2;
  echoed.parts[1].receivedQuantity = 1;
  echoed.status = 'Received';
  replies = [read(shared), read({ id: 'inv9', quantity: 5 }), read(echoed), read({ id: 'inv9', quantity: 8 })];
  const out = JSON.parse(text(await client.callTool({ name: 'receive_purchase_order', arguments: { id: 'po1', lines: [{ lineId: 'pl1', receivedQuantity: 2 }, { lineId: 'pl2', receivedQuantity: 1 }] } })));
  assert.equal(calls.filter(c => c.path === '/v3/inventory_part/inv9').length, 2, 'one read before and one after, not one per line');
  assert.equal(out.stock.length, 1);
  assert.deepEqual([out.stock[0].expectedChange, out.stock[0].actualChange, out.stock[0].lines], [3, 3, ['pl1', 'pl2']]);
  assert.equal(out.verified, true, JSON.stringify(out.differences));
});

test('a stock read that fails before the save does not stop the receive, and leaves it unverified', async () => {
  const before = po();
  const echoed = clone(before);
  echoed.parts[1].receivedQuantity = 1;
  echoed.status = 'Received';
  // 404, not a 5xx: the client retries a failed read on 5xx, which would take the next reply in this fixture.
  replies = [read(before), { status: 404, body: { success: false, message: 'not found' } }, read(echoed), read({ id: 'inv9', quantity: 4 })];
  const out = JSON.parse(text(await client.callTool({ name: 'receive_purchase_order', arguments: { id: 'po1', lines: [{ lineId: 'pl2', receivedQuantity: 1 }] } })));
  assert.equal(out.executed, true);
  assert.equal(out.verified, false);
  assert.match(out.differences.join(' '), /inventory part inv9: stock before the save could not be read/);
});

test('a dry run names the stock a receive will move and reads no inventory', async () => {
  const linkedTire = po({ tires: [{ ...po().tires[0], inventoryTireId: 'invT' }] });
  replies = [read(linkedTire)];
  const out = JSON.parse(text(await client.callTool({ name: 'receive_purchase_order', arguments: { id: 'po1', dryRun: true, lines: [{ lineId: 'tl1', receivedQuantity: 4 }, { lineId: 'pl2', receivedQuantity: 1 }] } })));
  assert.deepEqual(calls.map(c => c.method), ['GET']);
  assert.deepEqual(out.stock.map((x: Record<string, unknown>) => [x.kind, x.inventoryId, x.expectedChange]).sort(), [['part', 'inv9', 1], ['tire', 'invT', 3]]);
});

test('a partial receive moves the PO to Received and leaves the other lines byte-identical', async () => {
  const before = po();
  replies = [read(before), read({ ...clone(before), status: 'Received' })];
  const r = await client.callTool({ name: 'receive_purchase_order', arguments: { id: 'po1', lines: [{ lineId: 'pl1', receivedQuantity: 1 }] } });
  assert.notEqual(r.isError, true, text(r));
  const body = calls[1].body as { parts: unknown[]; tires: unknown[]; status: string; invoiceNumber?: string };
  assert.equal(body.status, 'Received');
  assert.equal((body.parts[0] as { receivedQuantity: number }).receivedQuantity, 1);
  assert.equal(JSON.stringify(body.parts[1]), JSON.stringify(before.parts[1]));
  assert.equal(JSON.stringify(body.tires), JSON.stringify(before.tires));
  assert.equal(body.invoiceNumber, 'INV-OLD', 'the invoice number goes back as read');
  assert.ok(!('externalNumber' in body) && !('number' in body));
  const out = JSON.parse(text(r));
  assert.equal(out.verified, false, 'the echo kept the old quantity, so the tool says so');
  assert.match(out.differences.join(' '), /line pl1: received 0, sent 1/);
});

test('fields that read null are left out of the save (the PUT keeps them)', async () => {
  replies = [read(po({ invoiceNumber: null, orderId: null, externalNumber: null }))];
  const r = JSON.parse(text(await client.callTool({ name: 'receive_purchase_order', arguments: { id: 'po1', dryRun: true, lines: [{ lineId: 'pl1', receivedQuantity: 1 }] } })));
  for (const key of ['invoiceNumber', 'orderId', 'externalNumber', 'number']) assert.ok(!(key in r.body), key);
});

test('over-receive, unknown lines, lowering and cancelled lines are refused after the read: nothing is written', async () => {
  const cases: Array<[Record<string, unknown>, RegExp, Record<string, unknown>?]> = [
    [{ lineId: 'pl1', receivedQuantity: 3 }, /received 3 is more than the 2 ordered/],
    [{ lineId: 'nope', receivedQuantity: 1 }, /line nope is not on this PO \(lines: pl1, pl2, tl1\)/],
    [{ lineId: 'tl1', receivedQuantity: 0 }, /1 already received; lowering it is not a receive/],
    [{ lineId: 'pl2', receivedQuantity: 1 }, /line pl2 is cancelled/, { parts: [po().parts[0], { ...po().parts[1], status: 'Cancelled' }] }],
    [{ lineId: 'tl1', receivedQuantity: 1 }, /nothing to change/],
  ];
  for (const [line, message, overrides] of cases) {
    calls = [];
    replies = [read(po(overrides))];
    const r = await client.callTool({ name: 'receive_purchase_order', arguments: { id: 'po1', lines: [line] } });
    assert.equal(r.isError, true, JSON.stringify(line));
    assert.match(text(r), message);
    assert.deepEqual(calls.map(c => c.method), ['GET'], 'only the read went out');
  }
});

test('cancelled POs and unplaced provider drafts are refused; a manual draft can be received', async () => {
  replies = [read(po({ status: 'Cancelled' }))];
  let r = await client.callTool({ name: 'receive_purchase_order', arguments: { id: 'po1', lines: [{ lineId: 'pl1', receivedQuantity: 2 }] } });
  assert.match(text(r), /cancelled; nothing was received/);
  replies = [read(po({ status: 'Draft', provider: 'PartsTech' }))];
  r = await client.callTool({ name: 'receive_purchase_order', arguments: { id: 'po1', lines: [{ lineId: 'pl1', receivedQuantity: 2 }] } });
  assert.match(text(r), /PartsTech draft: place it through PartsTech first/);
  assert.equal(calls.filter(c => c.method !== 'GET').length, 0);

  // The app's only way to receive a draft is straight to Fulfilled: a partial receive on a draft is refused.
  calls = [];
  replies = [read(po({ status: 'Draft' }))];
  r = await client.callTool({ name: 'receive_purchase_order', arguments: { id: 'po1', lines: [{ lineId: 'pl1', receivedQuantity: 2 }] } });
  assert.equal(r.isError, true);
  assert.match(text(r), /is a draft: the app receives a draft only in full/);
  assert.deepEqual(calls.map(c => c.method), ['GET']);

  calls = [];
  replies = [read(po({ status: 'Draft' })), read({ ...po(), status: 'Fulfilled' })];
  r = await client.callTool({ name: 'receive_purchase_order', arguments: { id: 'po1', lines: [{ lineId: 'pl1', receivedQuantity: 2 }, { lineId: 'pl2', receivedQuantity: 1 }, { lineId: 'tl1', receivedQuantity: 4 }] } });
  assert.notEqual(r.isError, true, text(r));
  assert.equal((calls.find(c => c.method === 'PUT')!.body as { status: string }).status, 'Fulfilled', 'a manual draft received in full goes to Fulfilled');
});

test('cancelled lines do not keep a PO from Fulfilled (a cancelled line counts as zero, as in the app)', async () => {
  const base = po();
  const withCancelled = po({ parts: [...base.parts,
    { id: 'pl3', name: 'Cancelled by vendor', quantity: 3, receivedQuantity: 0, costCents: 900, status: 'Cancelled' },
    { id: 'pl4', name: 'Zeroed', quantity: 0, receivedQuantity: 0, costCents: 100, status: 'Ordered' }] });
  const plan = planReceive(withCancelled, [{ lineId: 'pl1', receivedQuantity: 2 }, { lineId: 'pl2', receivedQuantity: 1 }, { lineId: 'tl1', receivedQuantity: 4 }]);
  assert.ok(typeof plan !== 'string', String(plan));
  assert.equal(plan.statusAfter, 'Fulfilled');
  const partial = planReceive(withCancelled, [{ lineId: 'pl1', receivedQuantity: 2 }]);
  assert.ok(typeof partial !== 'string', String(partial));
  assert.equal(partial.statusAfter, 'Received');
});

test('expectedUpdatedDate refuses a PO changed since the dry run, and lets an unchanged one through', async () => {
  replies = [read(po({ updatedDate: '2026-12-15T21:30:00.000Z' }))];
  const stale = await client.callTool({ name: 'receive_purchase_order', arguments: { id: 'po1', expectedUpdatedDate: '2026-12-15T20:00:00.000Z', lines: [{ lineId: 'pl1', receivedQuantity: 1 }] } });
  assert.equal(stale.isError, true);
  assert.match(text(stale), /changed since 2026-12-15T20:00:00.000Z \(now 2026-12-15T21:30:00.000Z\)/);
  assert.deepEqual(calls.map(c => c.method), ['GET']);

  calls = [];
  replies = [read(po()), read({ ...po(), status: 'Received' })];
  const fresh = await client.callTool({ name: 'receive_purchase_order', arguments: { id: 'po1', expectedUpdatedDate: '2026-12-15T20:00:00.000Z', lines: [{ lineId: 'pl1', receivedQuantity: 1 }] } });
  assert.notEqual(fresh.isError, true, text(fresh));
  assert.deepEqual(calls.map(c => c.method), ['GET', 'PUT']);
});

test('the check after the write reports any field or unnamed line Shopmonkey changed', async () => {
  const before = po();
  const answer = clone(before) as ReturnType<typeof po> & Record<string, unknown>;
  answer.parts[0].receivedQuantity = 2;
  answer.status = 'Received';
  answer.note = 'something else';
  answer.number = '9701';
  answer.parts[1].costCents = 1;
  (answer.tires as unknown[]).push({ id: 'tl9', name: 'Surprise', quantity: 1, receivedQuantity: 0 });
  replies = [read(before), read(answer)];
  const out = JSON.parse(text(await client.callTool({ name: 'receive_purchase_order', arguments: { id: 'po1', lines: [{ lineId: 'pl1', receivedQuantity: 2 }] } })));
  assert.equal(out.verified, false);
  const all = out.differences.join(' | ');
  for (const pattern of [/note is "something else"/, /number is "9701", was "BT-77"/, /line pl2 \(not named\): costCents is 1, was 1500/, /line tl9 is new in the answer/]) assert.match(all, pattern);
  assert.doesNotMatch(all, /line pl1/, 'the named line came back as sent');
});

test('dryRun returns the exact body and sends nothing but the read', async () => {
  replies = [read(po())];
  const r = await client.callTool({ name: 'receive_purchase_order', arguments: { id: 'po1', dryRun: true, lines: [{ lineId: 'tl1', receivedQuantity: 3 }] } });
  assert.notEqual(r.isError, true, text(r));
  assert.deepEqual(calls.map(c => c.method), ['GET']);
  const out = JSON.parse(text(r));
  assert.equal(out.sent, false);
  assert.equal(out.updatedDate, '2026-12-15T20:00:00.000Z', 'pass it back as expectedUpdatedDate');
  assert.ok(!('externalNumber' in out.body) && !('number' in out.body), 'never the PO number fields');
  assert.deepEqual(out.request, { method: 'PUT', path: '/v3/purchase_order/po1' });
  assert.equal(out.body.status, 'Received');
  assert.equal(out.body.tires[0].receivedQuantity, 3);
  assert.equal(out.body.externalNumber, undefined);
});

test('receive input is checked before anything is read', async () => {
  const bad: Array<[Record<string, unknown>, RegExp]> = [
    [{ id: 'po1', lines: [] }, /1 to 200 lines/],
    [{ id: 'po1', lines: [{ lineId: 'pl1', receivedQuantity: -1 }] }, /number of 0 or more/],
    [{ id: 'po1', lines: [{ lineId: 'pl1', receivedQuantity: 1, status: 'Received' }] }, /must be \{ lineId, receivedQuantity \}/],
    [{ id: 'po1', lines: [{ lineId: 'pl1', receivedQuantity: 1 }, { lineId: 'pl1', receivedQuantity: 2 }] }, /named twice/],
    [{ id: 'po1', invoiceNumber: 'x'.repeat(22), lines: [{ lineId: 'pl1', receivedQuantity: 1 }] }, /1 to 21 characters/],
    [{ id: 'po1', lines: [{ lineId: 'pl1', receivedQuantity: 1 }], status: 'Fulfilled' }, /has no argument "status"/],
  ];
  for (const [args, message] of bad) {
    const r = await client.callTool({ name: 'receive_purchase_order', arguments: args });
    assert.equal(r.isError, true, JSON.stringify(args));
    assert.match(text(r), message);
  }
  assert.equal(calls.length, 0);
});

test('the generic PUT /purchase_order/:id still refuses lines and status; receive goes only through its tool', async () => {
  const r = await client.callTool({ name: 'execute_api_write', arguments: { routeId: 'PUT /purchase_order/:id', pathParams: { id: 'po1' }, body: { parts: [], status: 'Fulfilled' } } });
  assert.equal(r.isError, true);
  assert.match(text(r), /"parts" is not documented|"status" is not documented/);
  assert.equal(calls.length, 0);
});

// ── returns ─────────────────────────────────────────────────────────────────

const noReturns = { body: { success: true, data: [], meta: { total: 0, hasMore: false } } };
// The return's note names the vendor and PO: the PO line, then its PO, are read before the create.
const poLine = { body: { success: true, data: { id: 'pl1', purchaseOrderId: 'po1' } } };
const poForReturn = { body: { success: true, data: { id: 'po1', number: '9421', vendor: { name: 'TireHub' }, providerData: { smPayload: { order: { poNumber: '5704' } } } } } };
const orderParts = (overrides: Record<string, unknown> = {}) => ({ body: { success: true, data: [
  { id: 'op0', name: 'Other', quantity: 1, wholesaleCostCents: 100, vendorId: 'v1' },
  { id: 'op1', name: 'Alternator', partNumber: 'ALT-1', quantity: 2, wholesaleCostCents: 1500, vendorId: 'v1', purchaseOrderPartId: 'pl1', ...overrides },
] } });

test('a part return is created from the order line as the app does: link, kind, the line cost, Not Ready', async () => {
  replies = [orderParts(), noReturns, poLine, poForReturn, { body: { success: true, data: { id: 'r1', status: 'NotReady', vendorId: 'v1' } } }];
  const r = await client.callTool({ name: 'create_part_return', arguments: { orderId: 'o1', partId: 'op1', type: 'Part', quantity: 1, reason: 'Wrong Part', referenceId: 'RA-1', vendorInvoiceNumber: '63371484' } });
  assert.notEqual(r.isError, true, text(r));
  assert.deepEqual(calls.map(c => `${c.method} ${c.path}`), ['GET /v3/order/o1/part', 'POST /v3/part_return/search', 'GET /v3/purchase_order_part/pl1', 'GET /v3/purchase_order/po1', 'POST /v3/part_return']);
  assert.deepEqual(calls[1].body, { where: { partId: { in: ['op1'] } } }, 'the search the order screen makes');
  assert.deepEqual(calls[4].body, {
    partId: 'op1', partReturnPartType: 'PartReturn', returnType: 'PartReturn', quantity: 1, amountCents: 1500, status: 'NotReady',
    note: 'Vendor TireHub; PO 9421 (vendor order 5704); credit USD 15.00; invoice 63371484',
    reason: 'Wrong Part', referenceId: 'RA-1', vendorInvoiceNumber: '63371484',
  });
  const out = JSON.parse(text(r));
  assert.equal(out.from.vendorId, 'v1');
  assert.equal(out.from.purchaseOrderPartId, 'pl1');
  assert.equal(out.warning, undefined);
});

test('a core return needs its deposit amount, takes no reason, and can start Ready', async () => {
  replies = [orderParts(), noReturns, poLine, poForReturn, { body: { success: true, data: { id: 'r2' } } }];
  const r = await client.callTool({ name: 'create_part_return', arguments: { orderId: 'o1', partId: 'op1', type: 'Core', quantity: 1, amountCents: 2200, status: 'Ready', note: 'core tag 7' } });
  assert.notEqual(r.isError, true, text(r));
  assert.deepEqual(calls[4].body, { partId: 'op1', partReturnPartType: 'PartReturn', returnType: 'CoreReturn', quantity: 1, amountCents: 2200, status: 'Ready', note: 'Vendor TireHub; PO 9421 (vendor order 5704); credit USD 22.00\ncore tag 7' });

  calls = [];
  const noAmount = await client.callTool({ name: 'create_part_return', arguments: { orderId: 'o1', partId: 'op1', type: 'Core', quantity: 1 } });
  assert.match(text(noAmount), /core return needs amountCents/);
  const reason = await client.callTool({ name: 'create_part_return', arguments: { orderId: 'o1', partId: 'op1', type: 'Core', quantity: 1, amountCents: 1, reason: 'Defective' } });
  assert.match(text(reason), /part returns only/);
  const returned = await client.callTool({ name: 'create_part_return', arguments: { orderId: 'o1', partId: 'op1', type: 'Part', quantity: 1, status: 'Returned' } });
  assert.match(text(returned), /NotReady or Ready/);
  assert.equal(calls.length, 0, 'refused before any read');
});

test('a return is refused for an unknown line, more than the line holds, or a line with no vendor and no PO', async () => {
  const cases: Array<[Record<string, unknown>, Record<string, unknown>, RegExp]> = [
    [{ partId: 'zz' }, {}, /has no part line zz/],
    [{ quantity: 3 }, {}, /the line has 2; a return of 3 is more than that/],
    [{}, { vendorId: null, purchaseOrderPartId: null }, /no vendor and no purchase order/],
  ];
  for (const [args, line, message] of cases) {
    calls = []; resetJournal();
    replies = [orderParts(line)];
    const r = await client.callTool({ name: 'create_part_return', arguments: { orderId: 'o1', partId: 'op1', type: 'Part', quantity: 1, ...args } });
    assert.equal(r.isError, true);
    assert.match(text(r), message);
    assert.deepEqual(calls.map(c => c.method), ['GET']);
  }
  calls = []; resetJournal();
  replies = [orderParts({ vendorId: null }), noReturns, poLine, poForReturn, { body: { success: true, data: { id: 'r3', vendorId: null } } }];
  const viaPo = JSON.parse(text(await client.callTool({ name: 'create_part_return', arguments: { orderId: 'o1', partId: 'op1', type: 'Part', quantity: 1 } })));
  assert.match(viaPo.warning, /only a PO link/);
  assert.equal(viaPo.vendor, 'TireHub', 'the vendor Shopmonkey leaves empty comes from the PO');
  assert.match((calls[4].body as { note: string }).note, /^Vendor TireHub; PO 9421/);

  // A line with its own vendor and no PO: the vendor is read by id. A lookup that fails never blocks the return.
  calls = []; resetJournal();
  replies = [orderParts({ purchaseOrderPartId: null }), noReturns, { body: { success: true, data: { id: 'v1', name: "O'Reilly" } } }, { body: { success: true, data: { id: 'r4' } } }];
  const direct = JSON.parse(text(await client.callTool({ name: 'create_part_return', arguments: { orderId: 'o1', partId: 'op1', type: 'Part', quantity: 1 } })));
  assert.deepEqual(calls.map(c => `${c.method} ${c.path}`), ['GET /v3/order/o1/part', 'POST /v3/part_return/search', 'GET /v3/vendor/v1', 'POST /v3/part_return']);
  assert.equal(direct.vendor, "O'Reilly");
  calls = []; resetJournal();
  replies = [orderParts({ vendorId: null }), noReturns, { status: 404, body: { success: false, message: 'not found' } }, { body: { success: true, data: { id: 'r5' } } }];
  const gap = JSON.parse(text(await client.callTool({ name: 'create_part_return', arguments: { orderId: 'o1', partId: 'op1', type: 'Part', quantity: 1 } })));
  assert.equal(gap.executed, true);
  assert.match(gap.warning, /PO line could not be read/);
  assert.match((calls[3].body as { note: string }).note, /^Vendor unknown; credit USD 15\.00$/);

  // One return per line, as on the order screen: a second create (or a retry) is refused after the search.
  calls = []; resetJournal();
  replies = [orderParts(), { body: { success: true, data: [{ id: 'r1', partId: 'op1', returnType: 'PartReturn', status: 'Ready' }] } }];
  const twice = await client.callTool({ name: 'create_part_return', arguments: { orderId: 'o1', partId: 'op1', type: 'Core', quantity: 1, amountCents: 100 } });
  assert.match(text(twice), /already has return r1 \(PartReturn, Ready\)/);
  assert.deepEqual(calls.map(c => c.method), ['GET', 'POST'], 'the read and the search, no create');
});

test('the return note: the PO vendor wins and a different line vendor is flagged; a PO without a vendor name falls back; a long note is cut with a warning', async () => {
  // The line's own vendor (v1) is not the PO's (v9): the note names the PO's vendor and says so.
  replies = [orderParts(), noReturns, poLine, { body: { success: true, data: { ...poForReturn.body.data, vendorId: 'v9' } } }, { body: { success: true, data: { id: 'r6' } } }];
  const mismatch = JSON.parse(text(await client.callTool({ name: 'create_part_return', arguments: { orderId: 'o1', partId: 'op1', type: 'Part', quantity: 1 } })));
  assert.equal(mismatch.vendor, 'TireHub');
  assert.match(mismatch.warning, /line's vendor is not the PO's vendor: the note names the PO's vendor \(TireHub\)/);
  assert.equal(calls.length, 5, 'no extra lookup for the line vendor');

  // The same vendor on both: no warning.
  calls = []; resetJournal();
  replies = [orderParts(), noReturns, poLine, { body: { success: true, data: { ...poForReturn.body.data, vendorId: 'v1' } } }, { body: { success: true, data: { id: 'r7' } } }];
  const same = JSON.parse(text(await client.callTool({ name: 'create_part_return', arguments: { orderId: 'o1', partId: 'op1', type: 'Part', quantity: 1 } })));
  assert.equal(same.warning, undefined);

  // A PO with no vendor name: the line's vendor is read by id.
  calls = []; resetJournal();
  replies = [orderParts(), noReturns, poLine, { body: { success: true, data: { id: 'po1', number: '9500' } } }, { body: { success: true, data: { id: 'v1', name: 'Worldpac' } } }, { body: { success: true, data: { id: 'r8' } } }];
  const fallback = JSON.parse(text(await client.callTool({ name: 'create_part_return', arguments: { orderId: 'o1', partId: 'op1', type: 'Part', quantity: 1 } })));
  assert.deepEqual(calls.map(c => `${c.method} ${c.path}`).slice(2, 5), ['GET /v3/purchase_order_part/pl1', 'GET /v3/purchase_order/po1', 'GET /v3/vendor/v1']);
  assert.equal(fallback.vendor, 'Worldpac');
  assert.match((calls[5].body as { note: string }).note, /^Vendor Worldpac; PO 9500; credit USD 15\.00$/);

  // A caller note at the 2000-character limit: the header comes first, the end of the note is cut and the answer says so.
  calls = []; resetJournal();
  replies = [orderParts(), noReturns, poLine, poForReturn, { body: { success: true, data: { id: 'r9' } } }];
  const long = JSON.parse(text(await client.callTool({ name: 'create_part_return', arguments: { orderId: 'o1', partId: 'op1', type: 'Part', quantity: 1, note: 'n'.repeat(2000) } })));
  const sent = (calls[4].body as { note: string }).note;
  assert.equal(sent.length, 2000);
  assert.match(sent, /^Vendor TireHub; PO 9421/);
  assert.match(long.warning, /note was cut to 2000 characters: \d+ characters at the end of your note were dropped/);
});

test('returns move Ready -> Returned -> Refunded with the app enums, and delete needs confirm', async () => {
  replies = [{ body: { success: true, data: { id: 'r1', status: 'Returned' } } }, { body: { success: true, data: { id: 'r1', status: 'Refunded' } } }];
  const returned = await client.callTool({ name: 'update_part_return', arguments: { id: 'r1', body: { status: 'Returned', returnedDate: '2026-12-15T21:00:00.000Z' } } });
  assert.notEqual(returned.isError, true, text(returned));
  const refunded = await client.callTool({ name: 'update_part_return', arguments: { id: 'r1', body: { status: 'Refunded', refundedDate: '2026-12-16T15:00:00.000Z', creditInvoiceNumber: 'CM-9206293', creditMethod: 'Credit' } } });
  assert.notEqual(refunded.isError, true, text(refunded));
  assert.deepEqual(calls.map(c => `${c.method} ${c.path}`), ['PUT /v3/part_return/r1', 'PUT /v3/part_return/r1']);
  assert.deepEqual(calls[1].body, { status: 'Refunded', refundedDate: '2026-12-16T15:00:00.000Z', creditInvoiceNumber: 'CM-9206293', creditMethod: 'Credit' });

  calls = [];
  const gated = await client.callTool({ name: 'delete_part_return', arguments: { id: 'r1' } });
  assert.equal(gated.isError, true);
  assert.match(text(gated), /Confirm with the owner/);
  assert.equal(calls.length, 0);
  replies = [{ body: { success: true } }];
  const gone = await client.callTool({ name: 'delete_part_return', arguments: { id: 'r1', confirm: true } });
  assert.notEqual(gone.isError, true, text(gone));
  assert.deepEqual(calls.map(c => `${c.method} ${c.path}`), ['DELETE /v3/part_return/r1']);
  assert.equal(calls[0].body, undefined);
});

test('curated create routes: a return or a draft PO needs no confirm, and their field lists are enforced', async () => {
  for (const id of ['POST /part_return', 'POST /purchase_order']) {
    const route = findRoute({ routeId: id })!;
    assert.equal(route.source, 'webapp', id);
    assert.equal(needsConfirmation(route), false, id);
  }
  assert.equal(needsConfirmation(findRoute({ routeId: 'DELETE /part_return/:id' })!), true);

  replies = [{ body: { success: true, data: { id: 'r9' } } }];
  const ok = await client.callTool({ name: 'execute_api_write', arguments: { routeId: 'POST /part_return', body: { partReturnPartType: 'PurchaseOrderPartReturn', purchaseOrderPartId: 'pl1', quantity: 1, amountCents: 1500, status: 'Ready' } } });
  assert.notEqual(ok.isError, true, text(ok));
  calls = [];
  const noKind = await client.callTool({ name: 'execute_api_write', arguments: { routeId: 'POST /part_return', body: { partId: 'op1', quantity: 1 } } });
  assert.match(text(noKind), /"partReturnPartType" is required/);
  const vendor = await client.callTool({ name: 'execute_api_write', arguments: { routeId: 'POST /part_return', body: { partReturnPartType: 'PartReturn', partId: 'op1', vendorId: 'v1' } } });
  assert.match(text(vendor), /"vendorId" is not documented/);
  const provider = await client.callTool({ name: 'execute_api_write', arguments: { routeId: 'POST /purchase_order', body: { vendorId: 'v1', provider: 'PartsTech', parts: [] } } });
  assert.match(text(provider), /"provider" is not documented/);
  const noVendor = await client.callTool({ name: 'execute_api_write', arguments: { routeId: 'POST /purchase_order', body: { orderId: 'o1', parts: [] } } });
  assert.match(text(noVendor), /"vendorId" is required/);
  assert.equal(calls.length, 0);
});

test('with writes off the new purchasing tools are not listed', async () => {
  process.env.MCP_ENABLE_WRITES = 'false';
  const names = (await client.listTools()).tools.map(t => t.name);
  for (const n of ['receive_purchase_order', 'create_part_return', 'delete_part_return']) assert.ok(!names.includes(n), n);
  process.env.MCP_ENABLE_WRITES = 'true';
  const listed = (await client.listTools()).tools;
  for (const n of ['receive_purchase_order', 'create_part_return', 'delete_part_return']) {
    const t = listed.find(x => x.name === n);
    assert.ok(t, n);
    assert.equal(t.annotations?.readOnlyHint, false, n);
    // The deletion sits behind a confirm gate and receiving saves a whole PO; starting a return only adds a record.
    assert.equal(t.annotations?.destructiveHint, n !== 'create_part_return', n);
    assert.equal(t.annotations?.idempotentHint, n !== 'create_part_return', n);
  }
});
