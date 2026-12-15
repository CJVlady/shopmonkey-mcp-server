// The write journal: every call of a write tool leaves one row (dry runs and refusals too), reads leave none, and the
// row keeps IDs, outcome, verified and Shopmonkey's answers, never argument values or bodies.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import { createServer } from '../server.js';
import { resetJournal, readJournal, runAsCaller, journalStatus, recordIdsOf, safePath, closeJournal, initJournal } from '../journal.js';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join as joinPath } from 'node:path';
import { resetCallStatus } from '../status.js';

const originalFetch = globalThis.fetch;
let replies: Array<{ status?: number; body?: unknown }> = [];
let client: Client;
let server: ReturnType<typeof createServer>;
const SET = ['SHOPMONKEY_API_KEY', 'MCP_ENABLE_WRITES', 'SHOPMONKEY_COMPANY_ID', 'SHOPMONKEY_LOCATION_ID', 'SHOPMONKEY_TOOL_PROFILE'];
const saved = Object.fromEntries(SET.map(k => [k, process.env[k]]));

before(async () => {
  process.env.SHOPMONKEY_API_KEY = 'fixture-only';
  process.env.MCP_ENABLE_WRITES = 'true';
  delete process.env.SHOPMONKEY_COMPANY_ID;
  delete process.env.SHOPMONKEY_LOCATION_ID;
  delete process.env.SHOPMONKEY_TOOL_PROFILE;
  globalThis.fetch = (async () => {
    const reply = replies.shift() ?? {};
    return new Response(JSON.stringify(reply.body ?? { success: true, data: {} }), {
      status: reply.status ?? 200, headers: { 'Content-Type': 'application/json', 'Retry-After': '0' },
    });
  }) as typeof fetch;
  server = createServer();
  client = new Client({ name: 'journal-fixture', version: '1' });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  await client.connect(b);
});

after(async () => {
  await client?.close();
  await server?.close();
  globalThis.fetch = originalFetch;
  for (const k of SET) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
});

beforeEach(() => {
  replies = [];
  resetJournal();
  resetCallStatus();
});

const text = (r: Awaited<ReturnType<Client['callTool']>>) => (r.content as Array<{ text: string }>)[0].text;
const read = (data: unknown) => ({ body: { success: true, data } });
const po = () => ({
  id: 'po1', number: '9421', status: 'Ordered', provider: null, vendorId: 'v1', orderId: 'o1', invoiceNumber: null, note: null,
  customGst: false, customHst: false, customPst: false, customTax: false, fees: [], updatedDate: '2026-12-15T10:00:00.000Z',
  parts: [], tires: [{ id: 't1', name: 'Vantage UHP', number: 'VT 11368', quantity: 4, receivedQuantity: 0, returnedQuantity: 0, costCents: 6798, status: 'Ordered', inventoryTireId: null }],
});

test('a receive is journaled as written and verified, with the IDs and the Shopmonkey write, under the signed-in caller', async () => {
  const echoed = { ...po(), status: 'Fulfilled', invoiceNumber: '63371484', tires: [{ ...po().tires[0], receivedQuantity: 4 }] };
  replies = [read(po()), read(echoed)];
  const r = await runAsCaller({ subject: 'cj@nw-motors.com', client: 'Claude' }, () =>
    client.callTool({ name: 'receive_purchase_order', arguments: { id: 'po1', invoiceNumber: '63371484', lines: [{ lineId: 't1', receivedQuantity: 4 }] } }));
  assert.notEqual(r.isError, true, text(r));
  const { rows, matched } = readJournal();
  assert.equal(matched, 1);
  const row = rows[0];
  assert.equal(row.tool, 'receive_purchase_order');
  assert.equal(row.outcome, 'written');
  assert.equal(row.verified, true);
  assert.equal(row.dryRun, false);
  assert.deepEqual(row.recordIds, { id: 'po1' }, 'only IDs: not the invoice number, not the lines');
  assert.deepEqual(row.upstream.map(u => [u.method, u.route, u.path, u.status, u.ok]), [['PUT', 'PUT /purchase_order/:id', '/purchase_order/po1', 200, true]]);
  assert.equal(row.subject, 'cj@nw-motors.com');
  assert.equal(row.client, 'Claude');
  assert.ok(!JSON.stringify(row).includes('63371484'), 'argument values are not kept');
});

test('a dry run is journaled as no_write, a refusal as refused, and reads are not journaled', async () => {
  replies = [read(po())];
  await client.callTool({ name: 'receive_purchase_order', arguments: { id: 'po1', dryRun: true, lines: [{ lineId: 't1', receivedQuantity: 4 }] } });
  const refused = await client.callTool({ name: 'delete_payment', arguments: { id: 'pay1' } });
  assert.equal(refused.isError, true);
  replies = [read({ id: 'o1', number: '5704' })];
  await client.callTool({ name: 'get_order', arguments: { id: 'o1' } });
  const rows = readJournal().rows;
  assert.deepEqual(rows.map(r => [r.tool, r.outcome, r.dryRun, r.confirm]).sort(), [['delete_payment', 'refused', false, false], ['receive_purchase_order', 'no_write', true, false]]);
  assert.equal(rows.find(r => r.tool === 'delete_payment')!.subject, null, 'no caller outside the HTTP layer');
});

test('a write Shopmonkey refuses is journaled as upstream_error with its status, and nothing of the error text', async () => {
  replies = [read(po()), { status: 422, body: { success: false, message: 'Customer Jane Doe cannot be changed' } }];
  const r = await client.callTool({ name: 'receive_purchase_order', arguments: { id: 'po1', lines: [{ lineId: 't1', receivedQuantity: 4 }] } });
  assert.equal(r.isError, true);
  const row = readJournal().rows[0];
  assert.equal(row.outcome, 'upstream_error');
  assert.deepEqual(row.upstream.map(u => [u.route, u.status, u.ok]), [['PUT /purchase_order/:id', 422, false]]);
  assert.ok(!JSON.stringify(row).includes('Jane'));
});

test('get_write_journal filters by tool, record, outcome and CT day, and checks its arguments', async () => {
  replies = [read(po())];
  await client.callTool({ name: 'receive_purchase_order', arguments: { id: 'po1', dryRun: true, lines: [{ lineId: 't1', receivedQuantity: 4 }] } });
  await client.callTool({ name: 'delete_payment', arguments: { id: 'pay1' } });
  const ask = async (args: Record<string, unknown>) => JSON.parse(text(await client.callTool({ name: 'get_write_journal', arguments: args })));
  assert.equal((await ask({})).matched, 2);
  assert.equal((await ask({ tool: 'delete_payment' })).matched, 1);
  assert.equal((await ask({ recordId: 'po1' })).matched, 1);
  assert.equal((await ask({ outcome: 'refused' })).rows[0].tool, 'delete_payment');
  assert.equal((await ask({ until: '2000-01-01' })).matched, 0);
  const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Chicago' }).format(new Date());
  const day = await ask({ since: today, until: today });
  assert.equal(day.matched, 2, 'a bare date is the whole day in CT');
  assert.match(day.rows[0].atCT, / CT$/);
  const bad = await client.callTool({ name: 'get_write_journal', arguments: { recordId: "po1' OR 1=1" } });
  assert.equal(bad.isError, true);
  assert.equal(journalStatus().rows, 2);
});

test('record IDs: id, *Id and path parameters only, and only ID-shaped values', () => {
  assert.deepEqual(recordIdsOf({ id: 'po1', orderId: 'o1', note: 'call Jane', phone: '555-0100', customerId: 'Jane Doe', pathParams: { id: 'x9' }, body: { id: 'b1' } }),
    { id: 'po1', orderId: 'o1', 'path.id': 'x9' });
});

test('a write tool whose first read fails is journaled as upstream_error with the failed read, not as refused', async () => {
  replies = [{ status: 404, body: { success: false, message: 'not found' } }];
  const r = await client.callTool({ name: 'receive_purchase_order', arguments: { id: 'po1', lines: [{ lineId: 't1', receivedQuantity: 4 }] } });
  assert.equal(r.isError, true);
  const row = readJournal().rows[0];
  assert.equal(row.outcome, 'upstream_error');
  assert.deepEqual(row.upstream.map(u => [u.access, u.route, u.status, u.ok]), [['read', 'GET /purchase_order/:id', 404, false]]);
});

test('a write answered with a 5xx is journaled as uncertain: it may have been applied', async () => {
  replies = [read(po()), { status: 503, body: { success: false } }];
  const r = await client.callTool({ name: 'receive_purchase_order', arguments: { id: 'po1', lines: [{ lineId: 't1', receivedQuantity: 4 }] } });
  assert.equal(r.isError, true);
  const row = readJournal().rows[0];
  assert.equal(row.outcome, 'uncertain');
  assert.deepEqual(row.upstream.map(u => [u.route, u.status, u.code]), [['PUT /purchase_order/:id', 503, 'uncertain']]);
});

test('journaled paths keep IDs and literal segments only', () => {
  assert.equal(safePath('PUT /purchase_order/:id', '/purchase_order/po1?x=1'), '/purchase_order/po1');
  assert.equal(safePath('POST /order/:orderId/service', '/v3/order/o-9/service'), '/order/o-9/service');
  assert.equal(safePath('GET /vehicle/vin/:vin', '/vehicle/vin/1HGCM82633A004352'), '/vehicle/vin/:vin', 'a VIN is not kept');
  assert.equal(safePath('POST (undocumented path)', '/customer/jane@example.com'), '(undocumented path)');
});

test('a record ID with an underscore matches exactly (LIKE wildcards are escaped)', async () => {
  replies = [read(po())];
  await client.callTool({ name: 'receive_purchase_order', arguments: { id: 'a_b', dryRun: true, lines: [{ lineId: 't1', receivedQuantity: 4 }] } });
  replies = [read(po())];
  await client.callTool({ name: 'receive_purchase_order', arguments: { id: 'axb', dryRun: true, lines: [{ lineId: 't1', receivedQuantity: 4 }] } });
  const out = JSON.parse(text(await client.callTool({ name: 'get_write_journal', arguments: { recordId: 'a_b' } })));
  assert.equal(out.matched, 1);
});

test('a 4.4.0 journal file on the volume gets the approval column in place and keeps its rows', async () => {
  const dir = mkdtempSync(joinPath(tmpdir(), 'journal-'));
  const file = joinPath(dir, 'write-journal.sqlite');
  const old = new DatabaseSync(file);
  old.exec(`CREATE TABLE write_journal (id TEXT PRIMARY KEY, at TEXT NOT NULL, tool TEXT NOT NULL, subject TEXT, client TEXT,
    dry_run INTEGER NOT NULL, confirm INTEGER NOT NULL, outcome TEXT NOT NULL, verified INTEGER, record_ids TEXT NOT NULL,
    upstream TEXT NOT NULL, duration_ms INTEGER NOT NULL)`);
  old.prepare(`INSERT INTO write_journal VALUES ('old1', ?, 'receive_purchase_order', 'cj', 'Claude', 0, 0, 'written', 1, '{"id":"po1"}', '[]', 5)`).run(new Date().toISOString());
  old.close();
  const before = process.env.JOURNAL_PATH;
  process.env.JOURNAL_PATH = file;
  try {
    closeJournal();
    assert.equal(initJournal().durable, true);
    replies = [read(po())];
    await client.callTool({ name: 'receive_purchase_order', arguments: { id: 'po1', dryRun: true, lines: [{ lineId: 't1', receivedQuantity: 4 }] } });
    const rows = readJournal().rows;
    assert.equal(rows.length, 2);
    assert.equal(rows.find(r => r.id === 'old1')!.approval, null, 'old rows read with no approval');
  } finally {
    closeJournal();
    if (before === undefined) delete process.env.JOURNAL_PATH; else process.env.JOURNAL_PATH = before;
    rmSync(dir, { recursive: true, force: true });
    resetJournal();
  }
});
