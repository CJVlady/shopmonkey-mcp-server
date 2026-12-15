// Self-monitoring and self-updating: the server_status tool, clear key failures, the uptime and web-app drift
// workflows, the web-app drift script, protocol negotiation and the Railway restart policy.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Client, InMemoryTransport, LATEST_PROTOCOL_VERSION, SUPPORTED_PROTOCOL_VERSIONS, type JSONRPCMessage } from '@modelcontextprotocol/client';
import { createServer } from '../server.js';
import { resetRateLimitCoolDown, authFailureMessage } from '../client.js';
import { recordFailure, recordSuccess, resetCallStatus } from '../status.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')) as { version: string };
const originalFetch = globalThis.fetch;

type Reply = { status?: number; body?: unknown; headers?: Record<string, string> };
let replies: Reply[] = [];
let calls: string[] = [];
let client: Client;
let server: ReturnType<typeof createServer>;

const text = (r: unknown): string => ((r as { content: Array<{ text: string }> }).content[0]?.text ?? '');
const status = async () => JSON.parse(text(await client.callTool({ name: 'server_status', arguments: {} })));

before(async () => {
  process.env.SHOPMONKEY_API_KEY = 'fixture-key-not-real';
  delete process.env.SHOPMONKEY_COMPANY_ID;
  delete process.env.SHOPMONKEY_LOCATION_ID;
  delete process.env.SHOPMONKEY_TOOL_PROFILE;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    calls.push(`${init?.method ?? 'GET'} ${url.pathname}`);
    const reply = replies.shift() ?? {};
    return new Response(JSON.stringify(reply.body ?? { success: true, data: { id: 'order-secret-id' } }), {
      status: reply.status ?? 200,
      headers: { 'Content-Type': 'application/json', ...(reply.headers ?? {}) },
    });
  }) as typeof fetch;
  server = createServer();
  client = new Client({ name: 'self-healing-fixture', version: '1' });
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
  replies = [];
  calls = [];
  process.env.MCP_ENABLE_WRITES = 'false';
  resetRateLimitCoolDown();
  resetCallStatus();
});

// ── server_status ───────────────────────────────────────────────────────────

test('server_status is listed as a read-only tool when writes are off', async () => {
  const tool = (await client.listTools()).tools.find(t => t.name === 'server_status');
  assert.ok(tool, 'server_status is listed');
  assert.equal(tool.annotations?.readOnlyHint, true);
  assert.equal(tool.annotations?.destructiveHint, false);
});

test('server_status reports version, uptime, catalog counts and the write switch without calling Shopmonkey', async () => {
  const s = await status();
  assert.equal(calls.length, 0, 'no Shopmonkey call');
  assert.equal(s.version, pkg.version);
  assert.ok(Number.isInteger(s.uptimeSeconds) && s.uptimeSeconds >= 0);
  assert.ok(!Number.isNaN(Date.parse(s.startedAt)));
  assert.equal(s.catalog.documentedRoutes, 390);
  assert.equal(s.catalog.documentedReads + s.catalog.documentedWrites, 390);
  assert.equal(s.catalog.webAppRoutes, 7);
  assert.deepEqual({ registered: s.catalog.tools.registered, listed: s.catalog.tools.listed }, { registered: 171, listed: 65 });
  assert.equal(s.writesEnabled, false);
  assert.equal(s.scopeConfigured, false);
  assert.equal(s.toolProfile, 'full');
  assert.equal(s.apiKeyConfigured, true);
  assert.equal(s.shopmonkey.lastSuccess, null);
  assert.equal(s.shopmonkey.lastFailure, null);
  assert.equal(s.shopmonkey.keyRefused, false);
  assert.deepEqual(s.shopmonkey.rateLimit, { coolingDown: false, until: null });

  process.env.MCP_ENABLE_WRITES = 'true';
  const w = await status();
  assert.equal(w.writesEnabled, true);
  assert.deepEqual({ registered: w.catalog.tools.registered, listed: w.catalog.tools.listed }, { registered: 171, listed: 171 - 17 });
  assert.notEqual(w.catalog.tools.hash, s.catalog.tools.hash, 'a different tool list has a different hash');
});

test('server_status records the route template of the last success, never the record ID or the body', async () => {
  const r = await client.callTool({ name: 'get_order', arguments: { id: 'order-secret-id' } });
  assert.notEqual(r.isError, true, text(r));
  const raw = text(await client.callTool({ name: 'server_status', arguments: {} }));
  const s = JSON.parse(raw);
  assert.equal(s.shopmonkey.lastSuccess.route, 'GET /order/:id');
  assert.equal(s.shopmonkey.lastSuccess.access, 'read');
  assert.ok(Math.abs(Date.parse(s.shopmonkey.lastSuccess.at) - Date.now()) < 60_000);
  assert.equal(s.shopmonkey.lastFailure, null);
  assert.doesNotMatch(raw, /order-secret-id/);
});

test('a 401 says the key is invalid and how to fix it; server_status keeps only status and code', async () => {
  replies = [{ status: 401, body: { success: false, code: 'API-401aaa', message: 'body text that must not leak' } }];
  const r = await client.callTool({ name: 'get_order', arguments: { id: 'o1' } });
  assert.equal(r.isError, true);
  assert.match(text(r), /HTTP 401 API-401aaa/);
  assert.match(text(r), /invalid, revoked or expired/);
  assert.match(text(r), /active admin/);
  assert.match(text(r), /SHOPMONKEY_API_KEY/);
  assert.equal(calls.length, 1, 'a 401 is not retried');

  const raw = text(await client.callTool({ name: 'server_status', arguments: {} }));
  const s = JSON.parse(raw);
  assert.deepEqual(
    { route: s.shopmonkey.lastFailure.route, status: s.shopmonkey.lastFailure.status, code: s.shopmonkey.lastFailure.code },
    { route: 'GET /order/:id', status: 401, code: 'API-401aaa' },
  );
  assert.equal(s.shopmonkey.keyRefused, true);
  assert.doesNotMatch(raw, /must not leak|fixture-key-not-real|o1/);

  // It heals: the next good call clears keyRefused.
  await client.callTool({ name: 'get_order', arguments: { id: 'o2' } });
  const healed = await status();
  assert.equal(healed.shopmonkey.keyRefused, false);
  assert.equal(healed.shopmonkey.lastFailure.status, 401, 'the last failure stays visible');
});

test('403 API-472811 says the key owner role lost a permission and that an admin re-creates the key', async () => {
  replies = [{ status: 403, body: { success: false, code: 'API-472811', message: 'Forbidden' } }];
  const r = await client.callTool({ name: 'get_order', arguments: { id: 'o' } });
  assert.equal(r.isError, true);
  assert.match(text(r), /HTTP 403 API-472811/);
  assert.match(text(r), /role lost a permission/);
  assert.match(text(r), /creates a new API key/);
  assert.match(text(r), /active admin/);
  const s = await status();
  assert.equal(s.shopmonkey.lastFailure.code, 'API-472811');
  assert.equal(s.shopmonkey.keyRefused, true);
});

test('keyRefused survives later unrelated failures and clears only on a success', async () => {
  replies = [
    { status: 401, body: { success: false, code: 'API-401aaa', message: 'bad key' } },
    { status: 404, body: { success: false, code: 'API-b72ce5', message: 'Resource not found' } },
  ];
  await client.callTool({ name: 'get_order', arguments: { id: 'a' } });
  await client.callTool({ name: 'get_order', arguments: { id: 'b' } });
  const s = await status();
  assert.equal(s.shopmonkey.lastFailure.status, 404, 'the 404 is the last failure');
  assert.equal(s.shopmonkey.keyRefused, true, 'a later 404 does not hide the refused key');
  assert.equal(s.shopmonkey.lastKeyRefusal.status, 401);
  await client.callTool({ name: 'get_order', arguments: { id: 'c' } });
  const healed = await status();
  assert.equal(healed.shopmonkey.keyRefused, false);
  assert.equal(healed.shopmonkey.lastKeyRefusal, null);
});

test('a 403 API-472811 on a web-app route says to use the app and does not flag the key; on a route that worked before it does', async () => {
  process.env.MCP_ENABLE_WRITES = 'true';
  replies = [{ status: 403, body: { success: false, code: 'API-472811', message: 'Forbidden: Access denied to this resource' } }];
  const app = await client.callTool({ name: 'get_api_data', arguments: { routeId: 'GET /chatbot' } });
  assert.equal(app.isError, true);
  assert.match(text(app), /web-app route for the API key/);
  assert.match(text(app), /signed in to the Shopmonkey app/);
  assert.equal((await status()).shopmonkey.keyRefused, false, 'an app-only route refused to a key is not a broken key');

  // A published route that is not core and never worked here (a feature the account lacks): not a broken key either.
  replies = [{ status: 403, body: { success: false, code: 'API-472811', message: 'Forbidden' } }];
  await client.callTool({ name: 'get_api_data', arguments: { routeId: 'GET /tpi_scan' } });
  assert.equal((await status()).shopmonkey.keyRefused, false);

  // The same published route after it worked once: now the role lost a permission.
  replies = [
    { status: 200, body: { success: true, data: [] } },
    { status: 403, body: { success: false, code: 'API-472811', message: 'Forbidden' } },
  ];
  await client.callTool({ name: 'get_api_data', arguments: { routeId: 'GET /tpi_scan' } });
  await client.callTool({ name: 'get_api_data', arguments: { routeId: 'GET /tpi_scan' } });
  const s = await status();
  assert.equal(s.shopmonkey.keyRefused, true);
  assert.equal(s.shopmonkey.lastKeyRefusal.route, 'GET /tpi_scan');
});

test('a first 403 API-472811 on a core route flags the key; a success on one unknown path vouches for no other', async () => {
  replies = [{ status: 403, body: { success: false, code: 'API-472811', message: 'Forbidden' } }];
  await client.callTool({ name: 'get_order', arguments: { id: 'o1' } });
  assert.equal((await status()).shopmonkey.keyRefused, true, 'GET /order/:id is core');

  resetCallStatus();
  recordSuccess('GET', '/v3/not_in_any_catalog');
  recordFailure('GET', '/v3/another_unknown_path', 403, 'API-472811');
  assert.equal((await status()).shopmonkey.keyRefused, false, 'unknown paths share a label; one success proves nothing for another');
});

test('any other 403 names both causes: a feature the account lacks or a missing role permission', async () => {
  replies = [{ status: 403, body: { success: false, code: 'API-999999', message: 'TPI not included' } }];
  const r = await client.callTool({ name: 'get_order', arguments: { id: 'o' } });
  assert.match(text(r), /does not include this feature/);
  assert.match(text(r), /role lacks the permission/);
  assert.equal((await status()).shopmonkey.keyRefused, false, 'a feature refusal is not a broken key');
});

test('a 401 without a JSON body still gets the key explanation', () => {
  const message = authFailureMessage(401, undefined, undefined);
  assert.match(message, /HTTP 401\)/);
  assert.match(message, /invalid, revoked or expired/);
  assert.doesNotMatch(message, /Shopmonkey said/);
});

test('server_status shows an active 429 cool-down and when it ends', async () => {
  replies = [{ status: 429, body: { success: false }, headers: { 'Retry-After': '60' } }];
  const r = await client.callTool({ name: 'get_order', arguments: { id: 'o' } });
  assert.equal(r.isError, true);
  const s = await status();
  assert.equal(s.shopmonkey.rateLimit.coolingDown, true);
  const until = Date.parse(s.shopmonkey.rateLimit.until);
  assert.ok(until > Date.now() + 50_000 && until <= Date.now() + 61_000, s.shopmonkey.rateLimit.until);
  assert.equal(s.shopmonkey.lastFailure.status, 429);
  assert.equal(s.shopmonkey.lastFailure.code, 'rate_limited');
});

// ── Protocol ────────────────────────────────────────────────────────────────

async function initializeWith(protocolVersion: string): Promise<string> {
  const s = createServer();
  const [a, b] = InMemoryTransport.createLinkedPair();
  await s.connect(a);
  const answer = new Promise<JSONRPCMessage>(resolve => { b.onmessage = resolve; });
  await b.start();
  await b.send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion, capabilities: {}, clientInfo: { name: 'probe', version: '1' } } });
  const message = await answer as { result?: { protocolVersion?: string } };
  await s.close();
  return message.result?.protocolVersion ?? '';
}

test('initialize (the 2025 handshake) negotiates the newest 2025-era revision', async () => {
  // 2026-07-28 has no initialize: it is served per request from the same server factory (http-transport and
  // mcp-protocol tests). Here only the 2025-era handshake is checked.
  assert.equal(LATEST_PROTOCOL_VERSION, '2025-11-25');
  assert.equal(SUPPORTED_PROTOCOL_VERSIONS[0], LATEST_PROTOCOL_VERSION);
  for (const version of ['2025-11-25', '2025-06-18', '2025-03-26']) {
    assert.ok(SUPPORTED_PROTOCOL_VERSIONS.includes(version), version);
    assert.equal(await initializeWith(version), version);
  }
  // A client asking for a revision the handshake does not know, 2026-07-28 included, gets the newest 2025-era one.
  assert.equal(await initializeWith('2026-07-28'), LATEST_PROTOCOL_VERSION);
  assert.equal(await initializeWith('2099-01-01'), LATEST_PROTOCOL_VERSION);
});

// ── Railway ─────────────────────────────────────────────────────────────────

test('railway.json restarts after repeated crashes and keeps the /ready health check', () => {
  const railway = JSON.parse(readFileSync(join(ROOT, 'railway.json'), 'utf8'));
  assert.equal(railway.deploy.healthcheckPath, '/ready');
  assert.ok(['ALWAYS', 'ON_FAILURE'].includes(railway.deploy.restartPolicyType));
  if (railway.deploy.restartPolicyType === 'ON_FAILURE') assert.ok(railway.deploy.restartPolicyMaxRetries >= 10);
  assert.equal(railway.deploy.numReplicas ?? 1, 1, 'OAuth state lives on one volume: exactly one replica');
});

// ── Workflows ───────────────────────────────────────────────────────────────

const workflow = (name: string): string => readFileSync(join(ROOT, '.github', 'workflows', name), 'utf8');

test('the issue steps never hide a result: with Issues turned off the failed run is the alert', () => {
  for (const name of ['uptime.yml', 'webapp-drift.yml']) {
    const y = workflow(name);
    assert.match(y, /- name: Open, update or close the [a-z-]+ issue\n(?:.*\n){0,2}\s+continue-on-error: true/, name);
    assert.match(y, /run: exit 1/, `${name} still fails the run`);
  }
  assert.match(workflow('webapp-drift.yml'), /GITHUB_STEP_SUMMARY/);
});

test('uptime.yml probes /ready and /health every 30 minutes and keeps one uptime issue, using only issues: write', () => {
  const y = workflow('uptime.yml');
  assert.match(y, /cron: '(\d{1,2}),(\d{1,2}) \* \* \* \*'/);
  const [, m1, m2] = /cron: '(\d{1,2}),(\d{1,2}) \* \* \* \*'/.exec(y)!;
  assert.equal(Number(m2) - Number(m1), 30);
  assert.match(y, /permissions:\n {2}issues: write\n/);
  assert.doesNotMatch(y, /contents:|secrets\./);
  assert.match(y, /vars\.MCP_PUBLIC_URL \|\| 'https:\/\/shopmonkey-mcp-production-d051\.up\.railway\.app'/);
  assert.match(y, /\/ready/);
  assert.match(y, /\/health/);
  assert.match(y, /'uptime'/);
  assert.match(y, /state: 'closed'/, 'closes the issue when green again');
});

test('webapp-drift.yml runs weekly and keeps one webapp-drift issue, without secrets', () => {
  const y = workflow('webapp-drift.yml');
  assert.match(y, /cron: '\d{1,2} \d{1,2} \* \* [0-6]'/);
  assert.match(y, /node scripts\/webapp-drift\.mjs --check/);
  assert.match(y, /permissions:\n {2}contents: read\n {2}issues: write\n/);
  assert.doesNotMatch(y, /secrets\./);
  assert.match(y, /'webapp-drift'/);
});

// ── Web-app drift script ────────────────────────────────────────────────────

type Drift = {
  BASELINE: string;
  readBuildId(html: string): string | undefined;
  chunkPaths(html: string, manifest?: string): string[];
  extractPaths(source: string): Set<string>;
  parseBaseline(text: string): Set<string>;
  formatBaseline(paths: Set<string>, buildId: string, date?: string): string;
  diffPaths(a: Set<string>, b: Set<string>): { added: string[]; removed: string[] };
  readApp(base: string, fetchText: (url: string) => Promise<string>, maxChunks?: number): Promise<{ buildId: string; chunks: number; paths: Set<string> }>;
};
const drift = (): Promise<Drift> => import(pathToFileURL(join(ROOT, 'scripts', 'webapp-drift.mjs')).href) as Promise<Drift>;

test('the drift script reads /v3 path literals as text: strings, template parameters, no query strings', async () => {
  const d = await drift();
  const source = 'a="/v3/audit_log",b=`/v3/customer/${t.id}/warranty`,c="/v3/blob/"+r.id,'
    + 'd=`/v3/inventory_part/${s.id}/image?authorization=${(0,r.y)()}`,e=\'/v3/order/x\',f="/v2/old",g="/v3",'
    + 'h="https://api.shopmonkey.cloud/v3/location",i="see /v3/not-a-literal"';
  assert.deepEqual([...d.extractPaths(source)].sort(), [
    '/v3/audit_log', '/v3/blob/', '/v3/customer/:param/warranty', '/v3/inventory_part/:param/image', '/v3/location', '/v3/order/x',
  ]);
});

test('the drift script finds the build id and the chunks listed in index.html and _buildManifest.js', async () => {
  const d = await drift();
  const html = '<script src="/_next/static/chunks/aa.js"></script><script>{"buildId":"b123"}</script>';
  assert.equal(d.readBuildId(html), 'b123');
  assert.equal(d.readBuildId('<html></html>'), undefined);
  assert.deepEqual(d.chunkPaths(html, 'self.__BUILD_MANIFEST={"/":["static/chunks/bb.js","static/chunks/aa.js"]}'),
    ['/_next/static/chunks/aa.js', '/_next/static/chunks/bb.js']);
});

test('the drift script follows lazily loaded chunks and refuses a partial app', async () => {
  const d = await drift();
  const listed = Array.from({ length: 20 }, (_, i) => `"static/chunks/c${i}.js"`).join(',');
  const files: Record<string, string> = {
    'https://x/': '{"buildId":"b1"}',
    'https://x/_next/static/b1/_buildManifest.js': `self.__BUILD_MANIFEST={"/":[${listed}]}`,
    'https://x/_next/static/chunks/c0.js': 'load(["static/chunks/lazy.js"]);x="/v3/order"',
    'https://x/_next/static/chunks/lazy.js': 'y=`/v3/message/${a}/internal`',
  };
  const fetchText = async (url: string) => files[url] ?? '';
  const app = await d.readApp('https://x', fetchText);
  assert.equal(app.buildId, 'b1');
  assert.equal(app.chunks, 21);
  assert.deepEqual([...app.paths].sort(), ['/v3/message/:param/internal', '/v3/order']);
  await assert.rejects(d.readApp('https://x', fetchText, 20), /more than 20 chunks/);
  files['https://x/_next/static/b1/_buildManifest.js'] = '{"/":["static/chunks/c0.js"]}';
  await assert.rejects(d.readApp('https://x', fetchText), /partial app/);
});

test('the drift script reports new and removed paths and round-trips its baseline', async () => {
  const d = await drift();
  const text = d.formatBaseline(new Set(['/v3/b', '/v3/a']), 'build-1', '2026-12-15');
  assert.match(text, /# build build-1, 2026-12-15, 2 paths/);
  assert.deepEqual([...d.parseBaseline(text)], ['/v3/a', '/v3/b']);
  assert.deepEqual(d.diffPaths(new Set(['/v3/a', '/v3/b']), new Set(['/v3/b', '/v3/c'])), { added: ['/v3/c'], removed: ['/v3/a'] });
});

test('the committed web-app baseline was generated from a real build', async () => {
  const d = await drift();
  const baseline = readFileSync(d.BASELINE, 'utf8');
  assert.match(baseline, /^# build [0-9a-f]{40}, \d{4}-\d{2}-\d{2}, \d+ paths$/m);
  const paths = d.parseBaseline(baseline);
  assert.ok(paths.size >= 300, `${paths.size} paths`);
  for (const p of paths) assert.match(p, /^\/v3\/[A-Za-z0-9_.~/:-]*$/);
  for (const p of ['/v3/part_return', '/v3/purchase_order', '/v3/order']) assert.ok(paths.has(p), p);
});

// ── Arguments are checked against the tool's schema ─────────────────────────

test('an argument the schema does not list is refused, with the allowed names, before anything runs', async () => {
  const r = await client.callTool({ name: 'search_api_routes', arguments: { query: 'part_return' } });
  assert.equal(r.isError, true);
  assert.match(text(r), /^Error: search_api_routes has no argument "query" \(allowed: [a-zA-Z, ]*\btext\b/);
  assert.equal(calls.length, 0);
  const ok = await client.callTool({ name: 'search_api_routes', arguments: { text: 'part_return', includeWebApp: true } });
  assert.notEqual(ok.isError, true, text(ok));
});

test('confirm: true is tolerated on a tool whose schema does not list it; any other stray argument is not', async () => {
  const r = await client.callTool({ name: 'search_api_routes', arguments: { text: 'order', confirm: true } });
  assert.notEqual(r.isError, true, text(r));
  const bad = await client.callTool({ name: 'search_api_routes', arguments: { text: 'order', confirm: 'yes' } });
  assert.equal(bad.isError, true);
  assert.match(text(bad), /has no argument "confirm"/);
});

test('a missing required argument is refused before the handler runs', async () => {
  const r = await client.callTool({ name: 'get_order', arguments: {} });
  assert.equal(r.isError, true);
  assert.equal(text(r), 'Error: get_order needs the argument "id" (required: id)');
  assert.equal(calls.length, 0);
});

test('confirm keeps its own message and is accepted where the schema lists it', async () => {
  process.env.MCP_ENABLE_WRITES = 'true';
  const refused = await client.callTool({ name: 'delete_webhook', arguments: { id: 'w' } });
  assert.match(text(refused), /repeat the call with confirm: true/);
  assert.equal(calls.length, 0);
  replies = [{ body: { success: true } }];
  const done = await client.callTool({ name: 'delete_webhook', arguments: { id: 'w', confirm: true } });
  assert.notEqual(done.isError, true, text(done));
  assert.deepEqual(calls, ['DELETE /v3/webhook/w']);
});

test('Dependabot proposes npm and GitHub Actions updates weekly', () => {
  const y = readFileSync(join(ROOT, '.github', 'dependabot.yml'), 'utf8');
  assert.match(y, /package-ecosystem: npm/);
  assert.match(y, /package-ecosystem: github-actions/);
  assert.equal((y.match(/interval: weekly/g) ?? []).length, 2);
});
