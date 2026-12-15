// Double-write protection (src/repeat-guard.ts) and the writing agent's letter on notes (src/agent-mark.ts), through
// the HTTP handler as in production: each request runs as its caller, whose client name comes from a test header.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { createServer as createHttpServer, type Server as HttpServer } from 'node:http';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { createMcpHandler } from '@modelcontextprotocol/server';
import { toNodeHandler } from '@modelcontextprotocol/node';
import { createServer } from '../server.js';
import { resetJournal, readJournal, runAsCaller } from '../journal.js';
import { resetCallStatus } from '../status.js';
import { agentLetter, markNote } from '../agent-mark.js';
import { CREATE_TOOLS, callIdentity, claimCall, guarded, resetRepeatGuard, REPEAT_WINDOW_MS } from '../repeat-guard.js';
import { NAMED_ROUTES } from '../tools/route-tools.js';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const originalFetch = globalThis.fetch;
const SET = ['SHOPMONKEY_API_KEY', 'MCP_ENABLE_WRITES', 'SHOPMONKEY_COMPANY_ID', 'SHOPMONKEY_LOCATION_ID', 'SHOPMONKEY_TOOL_PROFILE'];
const saved = Object.fromEntries(SET.map(k => [k, process.env[k]]));
let sent: Array<{ method: string; path: string; body?: Record<string, unknown> }> = [];
let delayMs = 0;
let failNext = false;
let http: HttpServer;
let port = 0;

async function connect(clientName: string): Promise<{ client: Client; close: () => Promise<void> }> {
  const client = new Client({ name: 'repeat-guard-fixture', version: '1' });
  await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/`), { requestInit: { headers: { 'x-test-client': clientName } } }));
  return { client, close: async () => { await client.close(); } };
}

before(async () => {
  const serve = toNodeHandler(createMcpHandler(() => createServer(), { legacy: 'stateless' }));
  http = createHttpServer((req, res) => {
    const client = String(req.headers['x-test-client'] ?? 'fixture');
    void runAsCaller({ subject: 'owner', client, clientId: `cid-${client}` }, () => serve(req, res));
  });
  await new Promise<void>(resolve => http.listen(0, '127.0.0.1', () => resolve()));
  port = (http.address() as { port: number }).port;
  process.env.SHOPMONKEY_API_KEY = 'fixture-only';
  process.env.MCP_ENABLE_WRITES = 'true';
  delete process.env.SHOPMONKEY_COMPANY_ID;
  delete process.env.SHOPMONKEY_LOCATION_ID;
  delete process.env.SHOPMONKEY_TOOL_PROFILE;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.hostname === '127.0.0.1') return originalFetch(input, init);
    sent.push({ method: init?.method ?? 'GET', path: url.pathname, body: init?.body ? JSON.parse(String(init.body)) : undefined });
    if (failNext) { failNext = false; throw new TypeError('fetch failed'); }
    if (delayMs) await new Promise(r => setTimeout(r, delayMs));
    return new Response(JSON.stringify({ success: true, data: { id: `m${sent.length}` } }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  }) as typeof fetch;
});

after(async () => {
  await new Promise<void>(resolve => http.close(() => resolve()));
  globalThis.fetch = originalFetch;
  for (const k of SET) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
});

beforeEach(() => {
  sent = [];
  delayMs = 0;
  failNext = false;
  resetJournal();
  resetCallStatus();
  resetRepeatGuard();
});

const text = (r: Awaited<ReturnType<Client['callTool']>>) => (r.content as Array<{ text: string }>)[0]?.text ?? '';
const note = (t: string, orderId = 'o1') => ({ body: { orderId, text: t } });

test('the agent letter: C for Claude, G for ChatGPT, none for other clients; "🤖 AI" stays at the front', () => {
  assert.equal(agentLetter('Claude'), 'C');
  assert.equal(agentLetter('Claude Code'), 'C');
  assert.equal(agentLetter('ChatGPT'), 'G');
  assert.equal(agentLetter('OpenAI connector'), 'G');
  assert.equal(agentLetter('NWM PO receiving (workspace)'), null);
  assert.equal(agentLetter(null), null);
  assert.equal(markNote('🤖 AI | moved to Parts Ordered | src: PO 9383', 'C'), '🤖 AI-C | moved to Parts Ordered | src: PO 9383');
  assert.equal(markNote('🤖 AI moved it', 'G'), '🤖 AI-G | moved it');
  assert.equal(markNote('starter backordered', 'C'), '🤖 AI-C | starter backordered');
  assert.equal(markNote('🤖 AI-G | claims to be GPT', 'C'), '🤖 AI-C | claims to be GPT', 'a note cannot claim another agent');
  assert.equal(markNote('🤖\uFE0F AI | variation selector', 'C'), '🤖 AI-C | variation selector');
  assert.equal(markNote('🤖 AIrbag light on', 'C'), '🤖 AI-C | 🤖 AIrbag light on', 'a word that starts with AI is text');
  assert.equal(markNote('🤖 AI-Generated estimate', 'G'), '🤖 AI-G | 🤖 AI-Generated estimate');
  assert.equal(markNote('plain', null), 'plain');
});

test('internal notes reach Shopmonkey with the writing agent\'s letter', async () => {
  for (const [client, expected] of [['Claude', '🤖 AI-C | starter backordered'], ['ChatGPT', '🤖 AI-G | starter backordered'], ['script', 'starter backordered']] as const) {
    const c = await connect(client);
    try {
      const r = await c.client.callTool({ name: 'add_internal_note', arguments: note('starter backordered', `o-${client}`) });
      assert.notEqual(r.isError, true, text(r));
    } finally { await c.close(); }
    assert.equal(sent.at(-1)?.body?.text, expected, client);
  }
  // The same through the generic route.
  const c = await connect('Claude');
  try {
    await c.client.callTool({ name: 'execute_api_write', arguments: { routeId: 'POST /message/internal', body: { orderId: 'o9', text: '🤖 AI | via the catalog' } } });
  } finally { await c.close(); }
  assert.equal(sent.at(-1)?.body?.text, '🤖 AI-C | via the catalog');
});

test('a create repeated within 10 minutes is refused before anything is sent; repeat: true lets a second copy through', async () => {
  const c = await connect('Claude');
  try {
    assert.notEqual((await c.client.callTool({ name: 'add_internal_note', arguments: note('waiting on parts') })).isError, true);
    assert.equal(sent.length, 1);
    const again = await c.client.callTool({ name: 'add_internal_note', arguments: note('waiting on parts') });
    assert.equal(again.isError, true);
    assert.match(text(again), /the same add_internal_note with the same arguments was written at \d{1,2}:\d{2} [AP]M CT by Claude; nothing was sent\. .*repeat: true/);
    assert.equal(sent.length, 1, 'nothing sent');
    // Another order or another text is another note.
    assert.notEqual((await c.client.callTool({ name: 'add_internal_note', arguments: note('waiting on parts', 'o2') })).isError, true);
    assert.notEqual((await c.client.callTool({ name: 'add_internal_note', arguments: note('parts arrived') })).isError, true);
    assert.equal(sent.length, 3);
    const deliberate = await c.client.callTool({ name: 'add_internal_note', arguments: { ...note('waiting on parts'), repeat: true } });
    assert.notEqual(deliberate.isError, true, text(deliberate));
    assert.equal(sent.length, 4);
    assert.equal(sent[3].body?.repeat, undefined, 'repeat never reaches Shopmonkey');
  } finally { await c.close(); }
  // Another agent sending the same create is caught too.
  const g = await connect('ChatGPT');
  try {
    const dup = await g.client.callTool({ name: 'add_internal_note', arguments: note('parts arrived') });
    assert.match(text(dup), /by Claude/);
  } finally { await g.close(); }
  const refused = readJournal({ outcome: 'refused' }).rows;
  assert.equal(refused.length, 2, 'refusals are journaled');
});

test('the window ends after 10 minutes, and an identical call still running is refused', async () => {
  const c = await connect('Claude');
  try {
    await c.client.callTool({ name: 'add_internal_note', arguments: note('window') });
    assert.ok('refusal' in claimCall('add_internal_note', note('window')));
    const later = claimCall('add_internal_note', note('window'), Date.now() + REPEAT_WINDOW_MS + 1000);
    assert.ok('release' in later, 'outside the window it may run');
    if ('release' in later) later.release();

    delayMs = 300;
    const [one, two] = await Promise.all([
      c.client.callTool({ name: 'add_internal_note', arguments: note('at once') }),
      c.client.callTool({ name: 'add_internal_note', arguments: note('at once') }),
    ]);
    const texts = [text(one), text(two)];
    assert.equal(texts.filter(t => /running right now/.test(t)).length, 1, texts.join(' | '));
    assert.equal(sent.filter(s => s.body?.text === '🤖 AI-C | at once').length, 1);
  } finally { await c.close(); }
});

test('a create whose answer never came blocks an identical one: it may have been written', async () => {
  const c = await connect('Claude');
  try {
    failNext = true;
    const lost = await c.client.callTool({ name: 'add_internal_note', arguments: note('lost answer') });
    assert.equal(lost.isError, true);
    assert.equal(readJournal({ tool: 'add_internal_note' }).rows[0].outcome, 'uncertain');
    const retry = await c.client.callTool({ name: 'add_internal_note', arguments: note('lost answer') });
    assert.match(text(retry), /may have been written \(its answer never came\)/);
    assert.equal(sent.length, 1);
  } finally { await c.close(); }
});

test('one request is one identity whatever tool sends it; confirm, repeat and dryRun do not count', () => {
  const routeId = NAMED_ROUTES.find(([n]) => n === 'add_part_to_service')![1];
  const body = { name: 'Brake pads', quantity: 1, wholesaleCostCents: 3800 };
  const named = callIdentity('add_part_to_service', { orderId: 'o1', serviceId: 's1', body });
  assert.equal(callIdentity('execute_api_write', { routeId, pathParams: { orderId: 'o1', serviceId: 's1' }, body: { quantity: 1, wholesaleCostCents: 3800, name: 'Brake pads' } }), named);
  assert.equal(callIdentity('execute_api_write', { method: 'POST', path: `/v3${routeId.split(' ')[1]}`, pathParams: { orderId: 'o1', serviceId: 's1' }, body }), named);
  assert.equal(callIdentity('add_part_to_service', { orderId: 'o1', serviceId: 's1', body, confirm: true, repeat: true, dryRun: false }), named);
  assert.notEqual(callIdentity('add_part_to_service', { orderId: 'o1', serviceId: 's2', body }), named);
  assert.match(named, /^[0-9a-f]{64}$/, 'a keyed hash, never the values');
});

test('every guarded tool exists; clock in and out may repeat; the route decides the method', () => {
  const root = join(import.meta.dirname, '..', '..');
  const names = new Set(readFileSync(join(root, 'src/tests/tool-names.txt'), 'utf8').split(/\s+/).filter(Boolean));
  for (const t of CREATE_TOOLS) assert.ok(names.has(t), `${t} is a tool`);
  assert.equal(guarded('execute_api_write', { routeId: 'POST /timesheet/clock_in', body: {} }), false);
  assert.equal(guarded('execute_api_write', { routeId: 'POST /order', method: 'PUT', body: {} }), true, 'routeId wins, as when the call is sent');
  assert.equal(guarded('execute_api_write', { routeId: ' POST /order', body: {} }), true);
});

test('only creates are guarded: updates, reads, dry runs and catalog searches pass', () => {
  assert.equal(guarded('add_internal_note', note('x')), true);
  assert.equal(guarded('create_payment', { orderId: 'o' }), true);
  assert.equal(guarded('execute_api_write', { routeId: 'POST /order', body: {} }), true);
  assert.equal(guarded('execute_api_write', { routeId: 'PUT /order/:id', pathParams: { id: 'o' }, body: {} }), false);
  assert.equal(guarded('execute_api_write', { method: 'POST', path: '/order', body: {} }), true);
  assert.equal(guarded('update_order', { id: 'o' }), false);
  assert.equal(guarded('assign_label', { id: 'l' }), false);
  assert.equal(guarded('receive_purchase_order', { id: 'po' }), false);
  assert.equal(guarded('create_part_return', { orderId: 'o', dryRun: true }), false);
  assert.equal(guarded('add_internal_note', { ...note('x'), repeat: true }), false);
});
