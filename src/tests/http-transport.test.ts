import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client, StreamableHTTPClientTransport, ProtocolErrorCode } from '@modelcontextprotocol/client';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const httpServerPath = join(__dirname, '..', 'http.js');

const TEST_AUTH_TOKEN = 'test-auth-secret-42';

let httpServer: ChildProcess | null = null;
let serverPort: number;

// D8: Parse actual port from stderr instead of hardcoding — avoids EADDRINUSE in parallel CI
async function waitForReady(child: ChildProcess, timeoutMs = 5000): Promise<number> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error('Timeout waiting for HTTP server to start'));
    }, timeoutMs);

    child.stderr!.on('data', (chunk: Buffer) => {
      const match = chunk.toString().match(/listening on :(\d+)/);
      if (match) {
        clearTimeout(timer);
        resolve(Number(match[1]));
      }
    });

    child.on('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`HTTP server exited early with code ${code}`));
    });
  });
}

// One server process for every test in this file.
before(async () => {
  httpServer = spawn('node', [httpServerPath], {
    stdio: ['pipe', 'pipe', 'pipe'],
    env: {
      ...process.env,
      NODE_ENV: 'test',
      OAUTH_STATE_PATH: '',
      SHOPMONKEY_API_KEY: 'test-key',
      MCP_AUTH_TOKEN: TEST_AUTH_TOKEN,
      OAUTH_SIGNING_SECRET: 's'.repeat(48),
      OAUTH_PASSWORD: 'p'.repeat(32),
      EXTERNAL_URL: 'https://bridge.example.com',
      MCP_ENABLE_WRITES: 'true',
      PORT: '0', // OS-assigned port
    },
  });

  serverPort = await waitForReady(httpServer);
});

after(() => {
  try { httpServer?.kill('SIGTERM'); } catch { /* already dead */ }
});

describe('HTTP Transport — smoke test', () => {
  it('responds 200 to tools/list JSON-RPC request with valid auth', async () => {
    const response = await fetch(`http://localhost:${serverPort}/`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Accept': 'application/json, text/event-stream',
        'Authorization': `Bearer ${TEST_AUTH_TOKEN}`,
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    });

    assert.equal(response.status, 200);

    const text = await response.text();

    // Response may be JSON or SSE — parse accordingly
    let tools: unknown[] | null = null;

    if (response.headers.get('content-type')?.includes('text/event-stream')) {
      const lines = text.split('\n');
      for (const line of lines) {
        if (line.startsWith('data: ')) {
          try {
            const parsed = JSON.parse(line.slice(6)) as Record<string, unknown>;
            const result = parsed.result as Record<string, unknown> | undefined;
            if (result?.tools) {
              tools = result.tools as unknown[];
              break;
            }
          } catch { /* non-JSON data line */ }
        }
      }
    } else {
      const json = JSON.parse(text) as Record<string, unknown>;
      const result = json.result as Record<string, unknown> | undefined;
      if (result?.tools) tools = result.tools as unknown[];
    }

    assert.ok(tools !== null, `Could not find tools in response: ${text.slice(0, 500)}`);
    assert.ok(tools!.length >= 69, `Expected at least 69 tools, got ${tools!.length}`);
  });

  // D3: Health check endpoint
  it('GET /health returns 200 with status ok', async () => {
    const response = await fetch(`http://localhost:${serverPort}/health`);
    assert.equal(response.status, 200);
    const body = await response.json() as { status: string; version: string; tools: { listed: number; hash: string } };
    assert.equal(body.status, 'ok');
    assert.match(body.version, /^\d+\.\d+\.\d+$/);
    assert.ok(body.tools.listed > 0);
    assert.match(body.tools.hash, /^[0-9a-f]{12}$/, 'a probe can tell which tool list answers');
  });

  it('GET /ready verifies OAuth state and returns hardened headers', async () => {
    const response = await fetch(`http://localhost:${serverPort}/ready`);
    assert.equal(response.status, 200);
    const body = await response.json() as Record<string, unknown>;
    assert.equal(body.status, 'ready');
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(response.headers.get('referrer-policy'), 'no-referrer');
    assert.equal(response.headers.get('x-frame-options'), 'DENY');
  });

  it('GET / returns 200 health check (load balancer probe)', async () => {
    const response = await fetch(`http://localhost:${serverPort}/`);
    assert.equal(response.status, 200);
    const body = await response.json() as Record<string, unknown>;
    assert.equal(body.status, 'ok');
  });

  // D1: Auth enforcement
  it('POST without auth token returns 401', async () => {
    const response = await fetch(`http://localhost:${serverPort}/`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    });
    assert.equal(response.status, 401);
    const body = await response.json() as Record<string, unknown>;
    assert.equal(body.error, 'unauthorized');
    assert.ok(response.headers.get('www-authenticate')?.includes('oauth-protected-resource'));
  });

  // DNS-rebinding guard (src/origin.ts): refused before auth, so a valid token does not help a foreign page.
  it('a foreign Host or Origin gets 403 even with a valid token; the server host and claude.ai pass', async () => {
    const { request } = await import('node:http');
    const send = (headers: Record<string, string>) => new Promise<{ status: number; body: string }>((resolve, reject) => {
      const req = request({ host: '127.0.0.1', port: serverPort, path: '/', method: 'POST', headers: {
        'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', Authorization: `Bearer ${TEST_AUTH_TOKEN}`, ...headers,
      } }, res => { let body = ''; res.on('data', c => { body += c; }); res.on('end', () => resolve({ status: res.statusCode ?? 0, body })); });
      req.on('error', reject);
      req.end(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }));
    });
    const evilHost = await send({ Host: 'evil.example.com' });
    assert.equal(evilHost.status, 403);
    assert.match(evilHost.body, /host not allowed/);
    const evilOrigin = await send({ Host: 'bridge.example.com', Origin: 'http://evil.example.com' });
    assert.equal(evilOrigin.status, 403);
    assert.match(evilOrigin.body, /origin not allowed/);
    assert.notEqual((await send({ Host: 'bridge.example.com' })).status, 403);
    assert.notEqual((await send({ Host: 'bridge.example.com', Origin: 'https://claude.ai' })).status, 403);
    assert.notEqual((await send({ Host: `localhost:${serverPort}` })).status, 403);
    // The guard covers the MCP endpoint only: probes and OAuth pages still answer.
    const health = await fetch(`http://localhost:${serverPort}/health`, { headers: { Origin: 'http://evil.example.com' } });
    assert.equal(health.status, 200);
  });

  it('POST with wrong auth token returns 401', async () => {
    const response = await fetch(`http://localhost:${serverPort}/`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': 'Bearer wrong-token',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    });
    assert.equal(response.status, 401);
  });
});

// ── Both protocol eras on the one endpoint ──────────────────────────────────
// 2025-era clients (claude.ai and ChatGPT connectors negotiate 2025-11-25 today) initialize and then post plain
// JSON-RPC; 2026-07-28 clients send no initialize and carry a per-request `_meta` envelope plus the standard headers.

const MODERN = '2026-07-28';
type RpcReply = { status: number; message: { result?: Record<string, unknown>; error?: { code: number; message: string } } };

/** POSTs one JSON-RPC message to / and returns the HTTP status and the reply, from a JSON body or an SSE stream. */
async function post(body: Record<string, unknown>, headers: Record<string, string> = {}): Promise<RpcReply> {
  const response = await fetch(`http://localhost:${serverPort}/`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Accept': 'application/json, text/event-stream',
      'Authorization': `Bearer ${TEST_AUTH_TOKEN}`,
      ...headers,
    },
    body: JSON.stringify(body),
  });
  const text = await response.text();
  if (!response.headers.get('content-type')?.includes('text/event-stream')) {
    return { status: response.status, message: text ? JSON.parse(text) : {} };
  }
  const messages = text.split('\n').filter(line => line.startsWith('data: ')).map(line => JSON.parse(line.slice(6)));
  return { status: response.status, message: messages.find(m => m.id === body.id) ?? {} };
}

let nextId = 100;
/** One request as a 2025-era client sends it after initialize (header only, no envelope). */
const legacyCall = (method: string, params: Record<string, unknown> = {}, version = '2025-11-25') =>
  post({ jsonrpc: '2.0', id: nextId++, method, params }, { 'MCP-Protocol-Version': version });
/** One request as a 2026-07-28 client sends it: the `_meta` envelope plus MCP-Protocol-Version, Mcp-Method and Mcp-Name. */
const modernCall = (method: string, params: Record<string, unknown> = {}) =>
  post({
    jsonrpc: '2.0', id: nextId++, method,
    params: {
      ...params,
      _meta: {
        'io.modelcontextprotocol/protocolVersion': MODERN,
        'io.modelcontextprotocol/clientCapabilities': {},
        'io.modelcontextprotocol/clientInfo': { name: 'raw-modern', version: '1' },
      },
    },
  }, {
    'MCP-Protocol-Version': MODERN,
    'Mcp-Method': method,
    ...(typeof params.name === 'string' ? { 'Mcp-Name': params.name } : {}),
    ...(typeof params.uri === 'string' ? { 'Mcp-Name': params.uri } : {}),
  });

const toolResult = (reply: RpcReply) => ({ content: reply.message.result?.content, isError: reply.message.result?.isError });

describe('HTTP Transport — no request reaches the MCP handler without a token, in either era', () => {
  const modernBody = (method: string) => JSON.stringify({
    jsonrpc: '2.0', id: 1, method,
    params: { _meta: { 'io.modelcontextprotocol/protocolVersion': MODERN, 'io.modelcontextprotocol/clientCapabilities': {}, 'io.modelcontextprotocol/clientInfo': { name: 'no-token', version: '1' } } },
  });
  for (const [label, init, path] of [
    ['a 2026-07-28 tools/list', { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', 'MCP-Protocol-Version': MODERN, 'Mcp-Method': 'tools/list' }, body: modernBody('tools/list') }, '/'],
    ['a 2026-07-28 server/discover', { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', 'MCP-Protocol-Version': MODERN, 'Mcp-Method': 'server/discover' }, body: modernBody('server/discover') }, '/'],
    ['DELETE /', { method: 'DELETE' }, '/'],
    ['GET /mcp', { method: 'GET', headers: { Accept: 'text/event-stream' } }, '/mcp'],
    ['POST /mcp', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) }, '/mcp'],
  ] as const) {
    it(`${label} without a token gets 401`, async () => {
      const response = await fetch(`http://localhost:${serverPort}${path}`, init as RequestInit);
      assert.equal(response.status, 401, label);
      await response.text();
    });
  }
});

describe('HTTP Transport — protocol 2026-07-28 and 2025 clients on one endpoint', () => {
  it('a 2026-07-28 client (SDK, pinned) discovers, lists and calls a tool without initialize', async () => {
    const client = new Client({ name: 'modern-fixture', version: '1' }, { versionNegotiation: { mode: { pin: MODERN } } });
    const transport = new StreamableHTTPClientTransport(new URL(`http://localhost:${serverPort}/`), {
      requestInit: { headers: { Authorization: `Bearer ${TEST_AUTH_TOKEN}` } },
    });
    await client.connect(transport);
    try {
      assert.equal(client.getProtocolEra(), 'modern');
      assert.equal(client.getNegotiatedProtocolVersion(), MODERN);
      const { tools } = await client.listTools();
      assert.ok(tools.some(t => t.name === 'create_order'), 'writes are on in this fixture');
      const result = await client.callTool({ name: 'server_status', arguments: {} });
      const content = result.content as Array<{ type: string; text: string }>;
      const status = JSON.parse(content[0].text) as { version: string; writesEnabled: boolean; catalog: { tools: { listed: number } } };
      assert.equal(status.version, '4.6.0');
      assert.equal(status.writesEnabled, true);
      assert.equal(status.catalog.tools.listed, tools.length);
    } finally {
      await client.close();
    }
  });

  for (const version of ['2025-11-25', '2025-06-18', '2025-03-26']) {
    it(`a ${version} client initializes and calls a tool over HTTP`, async () => {
      const init = await post({
        jsonrpc: '2.0', id: nextId++, method: 'initialize',
        params: { protocolVersion: version, capabilities: {}, clientInfo: { name: 'legacy-fixture', version: '1' } },
      });
      assert.equal(init.status, 200);
      assert.equal(init.message.result?.protocolVersion, version);
      assert.deepEqual((init.message.result?.serverInfo as { name: string }).name, 'shopmonkey-mcp-server');
      const initialized = await fetch(`http://localhost:${serverPort}/`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json', 'Accept': 'application/json, text/event-stream',
          'Authorization': `Bearer ${TEST_AUTH_TOKEN}`, 'MCP-Protocol-Version': version,
        },
        body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
      });
      assert.equal(initialized.status, 202);
      const call = await legacyCall('tools/call', { name: 'search_api_routes', arguments: { text: 'part_return' } }, version);
      assert.equal(call.status, 200);
      assert.equal(call.message.result?.isError, undefined);
      assert.match(String((call.message.result?.content as Array<{ text: string }>)[0].text), /part_return/);
    });
  }

  it('both eras list the same tools', async () => {
    const legacy = await legacyCall('tools/list');
    const modern = await modernCall('tools/list');
    assert.equal(legacy.status, 200);
    assert.equal(modern.status, 200);
    const tools = legacy.message.result?.tools as Array<{ name: string }>;
    assert.ok(tools.length > 100, String(tools.length));
    assert.deepEqual(modern.message.result?.tools, tools);
  });

  it('both eras return the same tool results, argument check, confirm gate and unknown-tool error', async () => {
    const calls: Array<[string, Record<string, unknown>, RegExp]> = [
      ['search_api_routes', { text: 'part_return' }, /part_return/],
      ['search_api_routes', { query: 'part_return' }, /^Error: search_api_routes has no argument "query" \(allowed: /],
      ['delete_webhook', { id: 'w1' }, /^Error: delete_webhook deletes data, can notify a customer or sends shop events outside\. Confirm with the owner/],
      ['no_such_tool', {}, /^Unknown tool: no_such_tool$/],
    ];
    for (const [name, args, expected] of calls) {
      const legacy = await legacyCall('tools/call', { name, arguments: args });
      const modern = await modernCall('tools/call', { name, arguments: args });
      assert.equal(legacy.status, 200, name);
      assert.equal(modern.status, 200, name);
      assert.deepEqual(toolResult(modern), toolResult(legacy), name);
      assert.match(String((legacy.message.result?.content as Array<{ text: string }>)[0].text), expected, name);
    }
  });

  it('a malformed 2026-07-28 request gets the SDK\'s JSON-RPC error and the server keeps serving', async () => {
    // Envelope that claims 2026-07-28 but omits the required clientCapabilities key.
    const missingKey = await post(
      { jsonrpc: '2.0', id: nextId++, method: 'tools/list', params: { _meta: { 'io.modelcontextprotocol/protocolVersion': MODERN } } },
      { 'MCP-Protocol-Version': MODERN, 'Mcp-Method': 'tools/list' },
    );
    assert.equal(missingKey.status, 400);
    assert.equal(missingKey.message.error?.code, ProtocolErrorCode.InvalidParams);
    assert.match(missingKey.message.error?.message ?? '', /Invalid _meta envelope for protocol revision 2026-07-28/);

    // The modern header without any envelope in the body.
    const headerOnly = await post({ jsonrpc: '2.0', id: nextId++, method: 'tools/list' }, { 'MCP-Protocol-Version': MODERN });
    assert.equal(headerOnly.status, 400);
    assert.equal(headerOnly.message.error?.code, ProtocolErrorCode.InvalidParams);

    // An envelope that names a revision the server does not serve.
    const unknownRevision = await post(
      { jsonrpc: '2.0', id: nextId++, method: 'tools/list', params: { _meta: {
        'io.modelcontextprotocol/protocolVersion': '2099-01-01', 'io.modelcontextprotocol/clientCapabilities': {},
      } } },
      { 'MCP-Protocol-Version': '2099-01-01', 'Mcp-Method': 'tools/list' },
    );
    assert.equal(unknownRevision.status, 400);
    assert.equal(unknownRevision.message.error?.code, ProtocolErrorCode.UnsupportedProtocolVersion);

    const health = await fetch(`http://localhost:${serverPort}/health`);
    assert.equal(health.status, 200);
    const after = await modernCall('tools/call', { name: 'search_api_routes', arguments: { text: 'part_return' } });
    assert.equal(after.status, 200);
    assert.equal(after.message.result?.isError, undefined);
  });
});

describe('HTTP Transport — instructions, prompts and resources are the same in both eras', () => {
  const initialize = () => post({
    jsonrpc: '2.0', id: nextId++, method: 'initialize',
    params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'legacy-ux', version: '1' } },
  });

  it('initialize (2025-11-25) and server/discover (2026-07-28) carry the same instructions and capabilities', async () => {
    const legacy = await initialize();
    const modern = await modernCall('server/discover');
    assert.equal(legacy.status, 200);
    assert.equal(modern.status, 200, JSON.stringify(modern.message));
    const instructions = legacy.message.result?.instructions;
    assert.equal(typeof instructions, 'string');
    assert.match(String(instructions), /confirm: true/);
    assert.equal(modern.message.result?.instructions, instructions);
    for (const result of [legacy.message.result, modern.message.result]) {
      const capabilities = result?.capabilities as Record<string, unknown>;
      assert.ok(capabilities.tools && capabilities.prompts && capabilities.resources, JSON.stringify(capabilities));
    }
  });

  it('both eras list and build the same prompts', async () => {
    const legacyList = await legacyCall('prompts/list');
    const modernList = await modernCall('prompts/list');
    assert.equal(legacyList.status, 200);
    assert.equal(modernList.status, 200);
    const prompts = legacyList.message.result?.prompts as Array<{ name: string }>;
    assert.deepEqual(prompts.map(p => p.name), ['shop_health', 'board_review', 'parts_and_returns', 'order_summary', 'daily_brief']);
    assert.deepEqual(modernList.message.result?.prompts, prompts);

    for (const params of [{ name: 'shop_health' }, { name: 'order_summary', arguments: { orderId: '5630' } }, { name: 'daily_brief', arguments: { since: '2026-12-14' } }]) {
      const legacy = await legacyCall('prompts/get', params);
      const modern = await modernCall('prompts/get', params);
      assert.equal(legacy.status, 200, params.name);
      assert.equal(modern.status, 200, params.name);
      assert.ok(Array.isArray(legacy.message.result?.messages), params.name);
      assert.deepEqual(modern.message.result?.messages, legacy.message.result?.messages, params.name);
    }

    const legacyUnknown = await legacyCall('prompts/get', { name: 'no_such_prompt' });
    const modernUnknown = await modernCall('prompts/get', { name: 'no_such_prompt' });
    assert.equal(legacyUnknown.message.error?.code, ProtocolErrorCode.InvalidParams);
    assert.equal(modernUnknown.message.error?.code, ProtocolErrorCode.InvalidParams);
    assert.match(legacyUnknown.message.error?.message ?? '', /Unknown prompt: no_such_prompt/);
    assert.match(modernUnknown.message.error?.message ?? '', /Unknown prompt: no_such_prompt/);
  });

  it('both eras list, template and read the same resources', async () => {
    for (const [method, key] of [['resources/list', 'resources'], ['resources/templates/list', 'resourceTemplates']] as const) {
      const legacy = await legacyCall(method);
      const modern = await modernCall(method);
      assert.equal(legacy.status, 200, method);
      assert.equal(modern.status, 200, method);
      assert.ok((legacy.message.result?.[key] as unknown[]).length > 0, method);
      assert.deepEqual(modern.message.result?.[key], legacy.message.result?.[key], method);
    }
    for (const uri of ['shopmonkey://catalog/summary', 'shopmonkey://never', `shopmonkey://route/${encodeURIComponent('GET /order/:id')}`]) {
      const legacy = await legacyCall('resources/read', { uri });
      const modern = await modernCall('resources/read', { uri });
      assert.equal(legacy.status, 200, uri);
      assert.equal(modern.status, 200, uri);
      assert.equal((legacy.message.result?.contents as Array<{ uri: string }>)[0].uri, uri);
      assert.deepEqual(modern.message.result?.contents, legacy.message.result?.contents, uri);
    }
    const summary = JSON.parse((((await legacyCall('resources/read', { uri: 'shopmonkey://catalog/summary' })).message.result?.contents) as Array<{ text: string }>)[0].text);
    assert.equal(summary.documented.routes, 390);
    assert.equal(summary.tools.listed, ((await legacyCall('tools/list')).message.result?.tools as unknown[]).length);

    const legacyMissing = await legacyCall('resources/read', { uri: 'shopmonkey://nothing' });
    const modernMissing = await modernCall('resources/read', { uri: 'shopmonkey://nothing' });
    assert.equal(legacyMissing.message.error?.code, ProtocolErrorCode.InvalidParams);
    assert.equal(modernMissing.message.error?.code, ProtocolErrorCode.InvalidParams);
  });

  it('both eras list tools with the same titles and hints', async () => {
    const tools = (await legacyCall('tools/list')).message.result?.tools as Array<{ name: string; title?: string; annotations?: Record<string, unknown> }>;
    const deleteWebhook = tools.find(t => t.name === 'delete_webhook');
    assert.equal(deleteWebhook?.title, 'Delete a webhook');
    assert.deepEqual(deleteWebhook?.annotations, { title: 'Delete a webhook', readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true });
    assert.deepEqual((await modernCall('tools/list')).message.result?.tools, tools);
  });
});

describe('HTTP Transport — write journal through the real HTTP stack', () => {
  async function call(name: string, args: Record<string, unknown>): Promise<{ isError?: boolean; content: Array<{ text: string }> }> {
    const response = await fetch(`http://localhost:${serverPort}/`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Accept': 'application/json, text/event-stream', 'Authorization': `Bearer ${TEST_AUTH_TOKEN}` },
      body: JSON.stringify({ jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name, arguments: args } }),
    });
    assert.equal(response.status, 200);
    const text = await response.text();
    const json = (response.headers.get('content-type')?.includes('text/event-stream')
      ? JSON.parse(text.split('\n').find(l => l.startsWith('data: ') && l.includes('"result"'))!.slice(6))
      : JSON.parse(text)) as { result: { isError?: boolean; content: Array<{ text: string }> } };
    return json.result;
  }

  it('journals a refused write under the authenticated caller, and get_write_journal reads it back', async () => {
    const refused = await call('delete_payment', { id: 'pay-http-1' });
    assert.equal(refused.isError, true, 'no confirm: refused before anything is sent');
    const journal = JSON.parse((await call('get_write_journal', { recordId: 'pay-http-1' })).content[0].text) as {
      matched: number; rows: Array<{ tool: string; outcome: string; subject: string | null; recordIds: Record<string, string> }>; journal: { durable: boolean };
    };
    assert.equal(journal.matched, 1);
    assert.equal(journal.rows[0].tool, 'delete_payment');
    assert.equal(journal.rows[0].outcome, 'refused');
    assert.equal(journal.rows[0].subject, 'static token', 'the caller reaches the tool through the MCP handler');
    assert.equal(journal.journal.durable, false, 'no OAUTH_STATE_PATH in this test: in memory');
  });
});
