// Release safety: the tool list a client sees is pinned (a removed or renamed tool breaks every client that still holds
// the old list, and Claude sessions keep the list they started with), server_status and /health name the build, and
// error reports to Sentry carry no shop or customer data.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import type { ErrorEvent } from '@sentry/node';
import { createServer } from '../server.js';
import { statusSnapshot } from '../tools/status.js';
import { scrub, reportUpstreamFailure, reportException } from '../telemetry.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const PINNED = join(ROOT, 'src', 'tests', 'tool-names.txt');
const SET = ['SHOPMONKEY_API_KEY', 'MCP_ENABLE_WRITES', 'SHOPMONKEY_COMPANY_ID', 'SHOPMONKEY_LOCATION_ID', 'SHOPMONKEY_TOOL_PROFILE', 'SENTRY_DSN'];
const saved = Object.fromEntries(SET.map(k => [k, process.env[k]]));
let client: Client;
let server: ReturnType<typeof createServer>;

before(async () => {
  process.env.SHOPMONKEY_API_KEY = 'fixture-key-not-real';
  process.env.MCP_ENABLE_WRITES = 'true';
  process.env.SHOPMONKEY_COMPANY_ID = 'company1';
  process.env.SHOPMONKEY_LOCATION_ID = 'location1';
  delete process.env.SHOPMONKEY_TOOL_PROFILE;
  delete process.env.SENTRY_DSN;
  server = createServer();
  client = new Client({ name: 'release-safety', version: '1' });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  await client.connect(b);
});

after(async () => {
  await client?.close();
  await server?.close();
  for (const k of SET) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
});

test('the full tool list matches src/tests/tool-names.txt: additions are deliberate, nothing disappears by accident', async () => {
  const listed = (await client.listTools()).tools.map(t => t.name).sort();
  const pinned = readFileSync(PINNED, 'utf8').split('\n').map(l => l.trim()).filter(Boolean).sort();
  const removed = pinned.filter(n => !listed.includes(n));
  const added = listed.filter(n => !pinned.includes(n));
  assert.deepEqual(removed, [], 'a removed or renamed tool breaks clients that still hold the old list: keep it (deprecate in its description) or update tool-names.txt on purpose');
  assert.deepEqual(added, [], 'a new tool: add its name to src/tests/tool-names.txt');
});

test('server_status names the build: version, commit and the hash of the listed tool names', async () => {
  const names = (await client.listTools()).tools.map(t => t.name).sort();
  const snap = statusSnapshot();
  assert.equal(snap.catalog.tools.listed, names.length);
  assert.equal(snap.catalog.tools.hash, createHash('sha256').update(names.join('\n')).digest('hex').slice(0, 12));
  assert.ok('commit' in snap);
});

test('error reports drop request data, user, breadcrumbs, extra data and frame variables, and cut long messages', () => {
  const event = {
    message: 'x'.repeat(1000),
    request: { headers: { authorization: 'Bearer secret' }, data: '{"customer":"Jane"}' },
    user: { ip_address: '1.2.3.4' },
    breadcrumbs: [{ message: 'GET /v3/customer/abc' }],
    extra: { args: { phone: '555' } },
    server_name: 'railway-host',
    exception: { values: [{ type: 'Error', value: 'y'.repeat(1000), stacktrace: { frames: [{ function: 'f', vars: { token: 'secret' } }] } }] },
    tags: { tool: 'get_order' },
  } as unknown as ErrorEvent;
  const out = scrub(event) as unknown as Record<string, unknown>;
  for (const key of ['request', 'user', 'breadcrumbs', 'extra', 'server_name']) assert.ok(!(key in out), key);
  assert.equal((out.message as string).length, 300);
  const ex = (out.exception as { values: Array<{ value: string; stacktrace: { frames: Array<Record<string, unknown>> } }> }).values[0];
  assert.equal(ex.value.length, 300);
  assert.ok(!('vars' in ex.stacktrace.frames[0]));
  assert.deepEqual(out.tags, { tool: 'get_order' }, 'tags stay: tool, route, status');
});

test('without SENTRY_DSN nothing is reported and nothing throws', () => {
  reportUpstreamFailure('GET /order', 503, null, false);
  reportUpstreamFailure('GET /order', null, 'timeout', false);
  reportException(new Error('boom'), { tool: 'get_order' });
});
