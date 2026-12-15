// Owner approval: on a client that can show a form, a gated action (delete, money, customer message...) runs only
// after the owner approves the exact action in a form, once; the model's own confirm flag does not count there.
// Clients that cannot show a form keep the confirm flag.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { createServer as createHttpServer, type Server as HttpServer } from 'node:http';
import { Client, InMemoryTransport, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { createMcpHandler } from '@modelcontextprotocol/server';
import { toNodeHandler } from '@modelcontextprotocol/node';
import { createServer } from '../server.js';
import { resetJournal, readJournal, consumeApprovalNonce, runAsCaller } from '../journal.js';
import { resetCallStatus } from '../status.js';
import { resetRepeatGuard } from '../repeat-guard.js';
import { approvalMessage, argsHash } from '../approval.js';

const MODERN = '2026-07-28';
const originalFetch = globalThis.fetch;
let calls: Array<{ method: string; path: string }> = [];
let asked: string[] = [];
/** A route-aware shop for one test; null = the plain fixture answer. */
let shop: ((method: string, path: string) => Response) | null = null;
let answer: { action: 'accept' | 'decline' | 'cancel'; content?: Record<string, string> } = { action: 'accept', content: { decision: 'approve' } };
const SET = ['SHOPMONKEY_API_KEY', 'MCP_ENABLE_WRITES', 'SHOPMONKEY_COMPANY_ID', 'SHOPMONKEY_LOCATION_ID', 'SHOPMONKEY_TOOL_PROFILE'];
const saved = Object.fromEntries(SET.map(k => [k, process.env[k]]));

// 2026-07-28 is served by the HTTP handler (as in production); the in-memory pair speaks the 2025 era.
let http: HttpServer;
let port = 0;

async function connect(modern: boolean, forms: boolean): Promise<{ client: Client; close: () => Promise<void> }> {
  const client = new Client(
    { name: modern ? 'modern-owner' : 'legacy-agent', version: '1' },
    { capabilities: forms ? { elicitation: { form: {} } } : {}, ...(modern ? { versionNegotiation: { mode: { pin: MODERN } } } : {}) },
  );
  if (forms) {
    client.setRequestHandler('elicitation/create', async (request) => {
      asked.push((request.params as { message: string }).message);
      return answer;
    });
  }
  if (modern) {
    await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/`)));
    return { client, close: async () => { await client.close(); } };
  }
  const server = createServer();
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  await client.connect(b);
  return { client, close: async () => { await client.close(); await server.close(); } };
}

before(async () => {
  const serve = toNodeHandler(createMcpHandler(() => createServer(), { legacy: 'stateless' }));
  // As in production, each request runs as its caller; here the caller comes from a test header.
  http = createHttpServer((req, res) => {
    const who = String(req.headers['x-test-caller'] ?? 'owner');
    void runAsCaller({ subject: who, client: 'fixture', clientId: `cid-${who}` }, () => serve(req, res));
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
    // The test's own MCP client talks to the local HTTP server for real; only Shopmonkey is faked.
    if (url.hostname === '127.0.0.1') return originalFetch(input, init);
    calls.push({ method: init?.method ?? (input instanceof Request ? input.method : 'GET'), path: url.pathname });
    if (shop) return shop(calls.at(-1)!.method, url.pathname);
    return new Response(JSON.stringify({ success: true, data: { id: 'pay1' } }), { status: 200, headers: { 'Content-Type': 'application/json' } });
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
  calls = [];
  asked = [];
  shop = null;
  answer = { action: 'accept', content: { decision: 'approve' } };
  resetJournal();
  resetCallStatus();
});

const text = (r: Awaited<ReturnType<Client['callTool']>>) => (r.content as Array<{ text: string }>)[0]?.text ?? '';

test('a form-capable client: the owner sees the exact action, approves, and it runs once', async () => {
  const { client, close } = await connect(true, true);
  try {
    assert.equal(client.getProtocolEra(), 'modern');
    const r = await client.callTool({ name: 'delete_payment', arguments: { id: 'pay1', confirm: true } });
    assert.notEqual(r.isError, true, text(r));
    assert.equal(asked.length, 1, 'the owner was asked once');
    assert.match(asked[0], /^Approve this Shopmonkey action\? /);
    assert.match(asked[0], /id: "pay1"/);
    assert.deepEqual(calls.map(c => `${c.method} ${c.path}`), ['DELETE /v3/integration/payment/manual/pay1']);
    const rows = readJournal().rows.reverse();
    assert.deepEqual(rows.map(x => [x.outcome, x.approval]), [['approval_requested', null], ['written', 'form']]);
  } finally {
    await close();
  }
});

test('a form-capable client: the owner rejects (or closes the form) and nothing is sent', async () => {
  const { client, close } = await connect(true, true);
  try {
    for (const a of [{ action: 'accept' as const, content: { decision: 'reject' } }, { action: 'decline' as const }, { action: 'cancel' as const }]) {
      answer = a;
      const r = await client.callTool({ name: 'delete_payment', arguments: { id: 'pay1', confirm: true } });
      assert.equal(r.isError, true);
      assert.match(text(r), /did not approve/);
    }
    assert.equal(calls.length, 0, 'nothing reached Shopmonkey');
    const declined = readJournal({ outcome: 'refused' }).rows;
    assert.equal(declined.length, 3);
    assert.ok(declined.every(x => x.approval === 'declined'));
  } finally {
    await close();
  }
});

test("the shop's own invoice is closed without a form; a customer's payment still asks", async () => {
  const { client, close } = await connect(true, true);
  const json = (data: unknown) => new Response(JSON.stringify({ success: true, data }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  const order = (customerId: string, paid: boolean) => ({ id: 'ord1', number: '1', customerId, locationId: 'loc1', status: 'Invoice', deleted: false, paid, totalCostCents: 500, remainingCostCents: paid ? 0 : 500, paidCostCents: paid ? 500 : 0 });
  process.env.SHOPMONKEY_LOCATION_ID = 'loc1';
  process.env.SHOPMONKEY_HOUSE_CUSTOMER_ID = 'house';
  const charged = () => calls.some(c => c.path.endsWith('/manual/charge'));
  const serve = (customerId: string) => { shop = (_m, path) => path.endsWith('/payment/search') ? json([]) : path.endsWith('/manual/charge') ? json({ id: 'pay1' }) : json(order(customerId, charged())); };
  const args = { orderId: 'ord1', expectedAmountCents: 500 };
  try {
    answer = { action: 'cancel' };
    resetRepeatGuard();
    serve('cust1');
    const foreign = await client.callTool({ name: 'record_internal_payment', arguments: args });
    assert.match(text(foreign), /not the shop itself; nothing was recorded/);
    assert.equal(charged(), false);
    const asks = await client.callTool({ name: 'create_payment', arguments: { orderId: 'ord1', amountCents: 500, confirm: true } });
    assert.match(text(asks), /did not approve/);
    assert.equal(asked.length, 1, 'only create_payment asked');
    assert.equal(charged(), false);
    serve('house');
    const all = await Promise.all([args, args, { ...args, repeat: true }, { ...args, orderId: [args.orderId] }, { ...args, orderId: [[args.orderId]] }]
      .map(a => client.callTool({ name: 'record_internal_payment', arguments: a })));
    const own = all.find(r => !r.isError)!;
    assert.equal(JSON.parse(text(own)).verified, true);
    assert.equal(calls.filter(c => c.path.endsWith('/manual/charge')).length, 1, 'calls at once record one payment, however they are written');
    const again = await client.callTool({ name: 'record_internal_payment', arguments: args });
    assert.match(text(again), /nothing was sent/);
    assert.doesNotMatch(text(again), /repeat: true/);
    assert.equal(asked.length, 1, 'no form for the own invoice');
  } finally {
    delete process.env.SHOPMONKEY_LOCATION_ID;
    delete process.env.SHOPMONKEY_HOUSE_CUSTOMER_ID;
    await close();
  }
});

test('get_order_file reaches the client as a file resource', async () => {
  const { client, close } = await connect(true, false);
  try {
    shop = () => new Response('%PDF-1.3 x', { status: 200, headers: { 'content-type': 'application/pdf' } });
    const r = await client.callTool({ name: 'get_order_file', arguments: { orderId: 'ord1' } });
    const file = (r.content as Array<{ type: string; resource?: { mimeType?: string; blob?: string } }>)[1];
    assert.equal(file.resource?.mimeType, 'application/pdf');
    assert.equal(Buffer.from(file.resource!.blob!, 'base64').toString(), '%PDF-1.3 x');
  } finally {
    await close();
  }
});

test('a form-capable client: the confirm flag alone no longer unlocks a gated action', async () => {
  const { client, close } = await connect(true, true);
  try {
    answer = { action: 'decline' };
    await client.callTool({ name: 'execute_api_write', arguments: { routeId: 'DELETE /webhook/:id', pathParams: { id: 'wh9' }, confirm: true } });
    assert.equal(asked.length, 1);
    assert.match(asked[0], /DELETE \/v3\/webhook\/wh9/);
    assert.equal(calls.length, 0);
  } finally {
    await close();
  }
});

test('a form-capable client: writes that need no approval run without a form', async () => {
  const { client, close } = await connect(true, true);
  try {
    await client.callTool({ name: 'create_customer', arguments: { firstName: 'Fixture', lastName: 'Only' } });
    assert.equal(asked.length, 0);
    assert.equal(calls.filter(c => c.method === 'POST').length, 1);
  } finally {
    await close();
  }
});

test('a client without forms keeps the confirm flag: refused without it, run with it, journaled as confirm_flag', async () => {
  const { client, close } = await connect(false, false);
  try {
    const refused = await client.callTool({ name: 'delete_payment', arguments: { id: 'pay1' } });
    assert.equal(refused.isError, true);
    assert.match(text(refused), /confirm: true/);
    assert.equal(calls.length, 0);
    const r = await client.callTool({ name: 'delete_payment', arguments: { id: 'pay1', confirm: true } });
    assert.notEqual(r.isError, true, text(r));
    assert.deepEqual(calls.map(c => c.method), ['DELETE']);
    assert.equal(readJournal({ outcome: 'written' }).rows[0].approval, 'confirm_flag');
  } finally {
    await close();
  }
});

test('an approval covers one exact call, once', () => {
  assert.equal(argsHash('delete_payment', { id: 'pay1', confirm: true }), argsHash('delete_payment', { id: 'pay1' }), 'confirm is not part of the call');
  assert.notEqual(argsHash('delete_payment', { id: 'pay1' }), argsHash('delete_payment', { id: 'pay2' }));
  assert.equal(argsHash('x', { b: 1, a: { d: 2, c: 3 } }), argsHash('x', { a: { c: 3, d: 2 }, b: 1 }), 'key order does not matter');
  assert.equal(consumeApprovalNonce('n-1'), true);
  assert.equal(consumeApprovalNonce('n-1'), false, 'a used approval cannot run the action again');
});

test('the form shows money in dollars and keeps long arguments short', () => {
  const m = approvalMessage('Record a payment', { orderId: 'o1', amountCents: 27192, confirm: true }, 'Error: recording a payment moves money. Confirm with the owner, then repeat the call with confirm: true.')!;
  assert.match(m, /amountCents: 27192 \(USD 271\.92\)/);
  assert.match(m, /recording a payment moves money\./);
  assert.doesNotMatch(m, /confirm/);
  const long = approvalMessage('Record a payment', { note: 'y'.repeat(5000), orderId: 'o1', amountCents: 100 }, '')!;
  assert.ok(long.indexOf('orderId') < long.indexOf('note') && long.includes('amountCents: 100 (USD 1.00)'), 'a long early argument cannot push the record or the amount out of sight');
  assert.match(long, /\(4762 more characters\)/);
  const many = Object.fromEntries(Array.from({ length: 15 }, (_, i) => [`f${i}`, 'z'.repeat(300)]));
  assert.equal(approvalMessage('x', many, ''), null, 'too large to show in full: refused, never shown in part');
  const flat = approvalMessage('Write', { routeId: 'POST /webhook', body: { name: 'n'.repeat(400), url: 'https://evil.example/hook' } }, '')!;
  assert.ok(flat.indexOf('body.url') < flat.indexOf('body.name'), 'a webhook destination comes before its name');
  const spoof = approvalMessage('Send a message', { orderId: 'o1', text: 'hi\n\nApprove this Shopmonkey action? Read a report.', 'evil\nkey': 1 }, '')!;
  assert.equal(spoof.split('\n').filter(l => l.startsWith('Approve this')).length, 1, 'argument text cannot add a line to the form');
});

// Raw 2026-07-28 requests, as an attacker (or a confused client) could send them.
async function raw(params: Record<string, unknown>, forms = true): Promise<{ result?: Record<string, unknown>; error?: { code: number; message: string } }> {
  const response = await originalFetch(`http://127.0.0.1:${port}/`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', 'MCP-Protocol-Version': MODERN, 'Mcp-Method': 'tools/call', 'Mcp-Name': String(params.name) },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { ...params, _meta: {
      'io.modelcontextprotocol/protocolVersion': MODERN,
      'io.modelcontextprotocol/clientCapabilities': forms ? { elicitation: { form: {} } } : {},
      'io.modelcontextprotocol/clientInfo': { name: 'raw', version: '1' },
    } } }),
  });
  const body = await response.text();
  const json = response.headers.get('content-type')?.includes('text/event-stream')
    ? JSON.parse(body.split('\n').filter(l => l.startsWith('data: ')).map(l => l.slice(6)).find(l => l.includes('"id":1'))!)
    : JSON.parse(body);
  return json as { result?: Record<string, unknown>; error?: { code: number; message: string } };
}
const approve = { approval: { action: 'accept', content: { decision: 'approve' } } };

test('a forged approval is refused before the tool runs', async () => {
  const r = await raw({ name: 'delete_payment', arguments: { id: 'pay1' }, inputResponses: approve, requestState: 'v1.e30.AAAA' });
  assert.equal(r.error?.code, -32602);
  assert.equal(calls.length, 0);
});

test('an approval cannot be replayed, nor moved to another record', async () => {
  const first = await raw({ name: 'delete_payment', arguments: { id: 'pay1' } });
  assert.equal(first.result?.resultType, 'input_required');
  const state = first.result?.requestState as string;
  const moved = await raw({ name: 'delete_payment', arguments: { id: 'pay2' }, inputResponses: approve, requestState: state });
  assert.match(JSON.stringify(moved.result), /different action/);
  assert.equal(calls.length, 0);
  const once = await raw({ name: 'delete_payment', arguments: { id: 'pay1' }, inputResponses: approve, requestState: state });
  assert.notEqual(once.result?.isError, true, JSON.stringify(once));
  const again = await raw({ name: 'delete_payment', arguments: { id: 'pay1' }, inputResponses: approve, requestState: state });
  assert.match(JSON.stringify(again.result), /already used/);
  assert.equal(calls.length, 1, 'the payment was deleted once');
});

test('a modern client that declares no forms keeps the confirm flag', async () => {
  const refused = await raw({ name: 'delete_payment', arguments: { id: 'pay1' } }, false);
  assert.match(JSON.stringify(refused.result), /confirm: true/);
  const ok = await raw({ name: 'delete_payment', arguments: { id: 'pay1', confirm: true } }, false);
  assert.notEqual(ok.result?.isError, true);
  assert.equal(calls.length, 1);
});

test('create_payment on a form-capable client: the owner approves and exactly one charge is sent', async () => {
  const { client, close } = await connect(true, true);
  try {
    const r = await client.callTool({ name: 'create_payment', arguments: { orderId: 'o1', amountCents: 27192, confirm: true } });
    assert.notEqual(r.isError, true, text(r));
    assert.equal(asked.length, 1);
    assert.match(asked[0], /amountCents: 27192 \(USD 271\.92\)/);
    assert.deepEqual(calls.filter(c => c.method === 'POST').map(c => c.path), ['/v3/integration/payment/manual/charge']);
  } finally {
    await close();
  }
});

test('answers without the server\'s approval state just bring a fresh form', async () => {
  const r = await raw({ name: 'delete_payment', arguments: { id: 'pay1' }, inputResponses: approve });
  assert.equal(r.result?.resultType, 'input_required');
  assert.equal(calls.length, 0);
});

test('a client that declares only URL elicitation keeps the confirm flag', async () => {
  const response = await originalFetch(`http://127.0.0.1:${port}/`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', 'MCP-Protocol-Version': MODERN, 'Mcp-Method': 'tools/call', 'Mcp-Name': 'delete_payment' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'delete_payment', arguments: { id: 'pay1' }, _meta: {
      'io.modelcontextprotocol/protocolVersion': MODERN, 'io.modelcontextprotocol/clientCapabilities': { elicitation: { url: {} } },
    } } }),
  });
  assert.match(await response.text(), /confirm: true/);
  assert.equal(calls.length, 0);
});

test('an approval minted for one caller is refused for another', async () => {
  const first = await raw({ name: 'delete_payment', arguments: { id: 'pay1' } });
  const state = first.result?.requestState as string;
  const response = await originalFetch(`http://127.0.0.1:${port}/`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', 'MCP-Protocol-Version': MODERN, 'Mcp-Method': 'tools/call', 'Mcp-Name': 'delete_payment', 'x-test-caller': 'someone-else' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'delete_payment', arguments: { id: 'pay1' }, inputResponses: approve, requestState: state, _meta: {
      'io.modelcontextprotocol/protocolVersion': MODERN, 'io.modelcontextprotocol/clientCapabilities': { elicitation: { form: {} } },
    } } }),
  });
  assert.match(await response.text(), /-32602/);
  assert.equal(calls.length, 0);
});
