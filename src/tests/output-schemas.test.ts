// Typed outputs (src/output-schemas.ts): read tools whose answer is an object this server builds declare its shape, and
// every successful answer carries structuredContent equal to its JSON text. The SDK client checks structuredContent
// against the listed outputSchema on every call, so each call below is also a schema check.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import { AjvJsonSchemaValidator } from '@modelcontextprotocol/server/validators/ajv';
import { createServer } from '../server.js';
import { OUTPUT_SCHEMAS, structuredAnswer } from '../output-schemas.js';

const originalFetch = globalThis.fetch;
let replies: unknown[] = [];
let client: Client;
let server: ReturnType<typeof createServer>;
const saved = { ...process.env };

before(async () => {
  process.env.SHOPMONKEY_API_KEY = 'fixture-only';
  process.env.SHOPMONKEY_COMPANY_ID = 'c1';
  process.env.SHOPMONKEY_LOCATION_ID = 'l1';
  delete process.env.SHOPMONKEY_TOOL_PROFILE;
  delete process.env.MCP_ENABLE_WRITES;
  globalThis.fetch = (async () => new Response(JSON.stringify(replies.shift() ?? { success: true, data: [] }), {
    status: 200, headers: { 'Content-Type': 'application/json' },
  })) as typeof fetch;
  server = createServer();
  client = new Client({ name: 'output-schema-fixture', version: '1' });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  await client.connect(b);
  await client.listTools(); // the client keeps each tool's outputSchema and checks every answer against it
});

after(async () => {
  await client?.close();
  await server?.close();
  globalThis.fetch = originalFetch;
  process.env = saved;
});

beforeEach(() => { replies = []; });

const text = (r: { content?: unknown }) => ((r.content as Array<{ text?: string }>)[0]?.text ?? '');
const scoped = (extra: Record<string, unknown> = {}) => ({ id: 'x1', companyId: 'c1', locationId: 'l1', ...extra });

test('at least 20 read tools declare an output schema; every schema is an object schema that compiles', async () => {
  const listed = (await client.listTools()).tools;
  const typed = listed.filter(t => t.outputSchema);
  // Full profile with the scope set: 8 own-shape tools, get_api_data, 19 named read routes, 17 scoped tools.
  assert.equal(typed.length, 45, `typed tools: ${typed.map(t => t.name).join(', ')}`);
  assert.equal(OUTPUT_SCHEMAS.size, 45);
  assert.equal(listed.find(t => t.name === 'get_order_pdf')?.outputSchema, undefined, 'binary answers are not sent twice');
  for (const name of ['get_api_data', 'get_order', 'search_purchase_orders', 'search_part_returns', 'get_purchase_order', 'list_vendors',
    'list_order_parts', 'get_order_parts_summary', 'server_status', 'get_write_journal', 'search_api_routes', 'get_api_route', 'search_customers']) {
    assert.ok(typed.some(t => t.name === name), `${name} has an outputSchema`);
  }
  const ajv = new AjvJsonSchemaValidator();
  for (const t of typed) {
    assert.equal(t.outputSchema!.type, 'object', t.name);
    assert.equal(typeof ajv.getValidator(t.outputSchema as never), 'function', t.name);
    assert.equal(t.annotations?.readOnlyHint, true, `${t.name} is a read tool`);
  }
  for (const name of OUTPUT_SCHEMAS.keys()) assert.ok(listed.some(t => t.name === name), `${name} is listed with the default settings`);
  // Bare lists keep text only: structuredContent must be an object.
  for (const name of ['list_orders', 'list_labels', 'list_users', 'list_workflow_statuses']) assert.equal(listed.find(t => t.name === name)?.outputSchema, undefined, name);
});

test('each schema family answers with structuredContent equal to its text', async () => {
  const cases: Array<[string, Record<string, unknown>, unknown[]]> = [
    ['get_api_data', { routeId: 'GET /order' }, [{ success: true, data: [scoped()], meta: { total: 1, hasMore: false } }]],
    ['search_part_returns', { body: { where: {} } }, [{ success: true, data: [] }]],
    ['get_purchase_order', { id: 'x1' }, [{ success: true, data: scoped() }]],
    ['list_vendors', {}, [{ success: true, data: [scoped()], meta: { total: 1, hasMore: false } }]],
    ['get_order', { id: 'x1' }, [{ success: true, data: { id: 'x1', number: 12 } }]],
    ['server_status', {}, []],
    ['get_write_journal', {}, []],
    ['search_api_routes', { text: 'purchase order' }, []],
    ['get_api_route', { routeId: 'GET /order/:id' }, []],
    ['search_customers', { query: 'smith' }, [{ success: true, data: [{ id: 'cu1', firstName: 'Ann', lastName: 'Smith' }], meta: { total: 1, hasMore: false } }]],
  ];
  for (const [name, args, answers] of cases) {
    replies = [...answers];
    const r = await client.callTool({ name, arguments: args });
    assert.notEqual(r.isError, true, `${name}: ${text(r)}`);
    assert.deepEqual(r.structuredContent, JSON.parse(text(r)), name);
  }
});

test('an error answer carries no structuredContent', async () => {
  const r = await client.callTool({ name: 'get_api_route', arguments: { routeId: 'GET /no/such/route' } });
  assert.equal(r.isError, true);
  assert.equal(r.structuredContent, undefined);
});

test('through the server, an answer that does not fit becomes an error that keeps the whole text', async () => {
  replies = [{ success: true, data: 'not a record' }];
  const r = await client.callTool({ name: 'get_order', arguments: { id: 'x1' } });
  assert.equal(r.isError, true);
  assert.equal(r.structuredContent, undefined);
  assert.match(text(r), /did not match this tool's declared output \(the answer is not a JSON object\)\. The answer follows:\n"not a record"/);
});

test('an answer that does not fit its schema becomes an error that keeps the whole text', () => {
  assert.equal(structuredAnswer('list_orders', '[]'), null, 'tools without a schema are left alone');
  assert.deepEqual(structuredAnswer('get_api_route', 'not json'), { problem: 'the answer is not JSON' });
  assert.deepEqual(structuredAnswer('get_api_route', '[1]'), { problem: 'the answer is not a JSON object' });
  const missing = structuredAnswer('server_status', '{"version":"1"}');
  assert.ok(missing && 'problem' in missing && /required|catalog/.test(missing.problem), JSON.stringify(missing));
  const fits = structuredAnswer('get_order', '{"id":"x1","extra":{"any":"thing"}}');
  assert.deepEqual(fits, { structured: { id: 'x1', extra: { any: 'thing' } } }, 'Shopmonkey records stay open objects');
});

test('the tool-choice eval names only tools that exist, once per task id', async () => {
  const { readFileSync } = await import('node:fs');
  const { join } = await import('node:path');
  const root = join(import.meta.dirname, '..', '..');
  const names = new Set(readFileSync(join(root, 'src/tests/tool-names.txt'), 'utf8').split(/\s+/).filter(Boolean));
  const { tasks } = JSON.parse(readFileSync(join(root, 'evals/tool-choice.json'), 'utf8')) as { tasks: Array<{ id: string; task: string; expect: string[] }> };
  assert.ok(tasks.length >= 30);
  assert.equal(new Set(tasks.map(t => t.id)).size, tasks.length);
  for (const t of tasks) {
    assert.ok(t.task.length > 10 && t.expect.length > 0, t.id);
    for (const e of t.expect) assert.ok(names.has(e), `${t.id}: ${e} is not a tool`);
  }
});
