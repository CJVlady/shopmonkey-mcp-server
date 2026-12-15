#!/usr/bin/env node
import 'dotenv/config';
import { createServer as createHTTPServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { randomUUID, timingSafeEqual } from 'node:crypto';
import { createMcpHandler } from '@modelcontextprotocol/server';
import { toNodeHandler } from '@modelcontextprotocol/node';
import { createServer } from './server.js';
import {
  handleOAuth,
  bearerFrom,
  accessTokenCaller,
  unauthorized,
  oauthConfigError,
  initializeOAuthState,
  closeOAuthState,
  oauthReady,
} from './oauth.js';
import { requestLog, securityHeaders } from './http-security.js';
import { statusSnapshot } from './tools/status.js';
import { initTelemetry, reportException, flushTelemetry } from './telemetry.js';
import { initJournal, runAsCaller, closeJournal, type Caller } from './journal.js';
import { originPolicy, originRefusal, noteOriginRefusal, refusalSites } from './origin.js';

// Optional static bearer token, kept for curl/CI and non-OAuth clients.
// Unlike the previous behaviour, leaving it unset no longer opens the server:
// OAuth is always enforced.
const STATIC_TOKEN = process.env.MCP_AUTH_TOKEN;

/** The caller an authenticated request speaks for, or null after answering 401. */
function checkAuth(req: IncomingMessage, res: ServerResponse): Caller | null {
  const presented = bearerFrom(req);
  if (presented) {
    const caller = accessTokenCaller(presented);
    if (caller) return caller;
    if (STATIC_TOKEN && presented.length === STATIC_TOKEN.length && timingSafeEqual(
      Buffer.from(presented, 'utf8'), Buffer.from(STATIC_TOKEN, 'utf8'))) return { subject: 'static token', client: null, clientId: null };
  }
  unauthorized(res);
  return null;
}

async function main(): Promise<void> {
  const PORT = Number(process.env.PORT ?? 3000);
  // Sentry, when SENTRY_DSN is set: crashes, unexpected tool faults and Shopmonkey outages reach the owner by email.
  initTelemetry(statusSnapshot().version);
  // The write journal lives beside the OAuth state on the volume; if it cannot open, writes still work and are journaled
  // in memory only (server_status says durable: false).
  const journal = initJournal();
  if (!journal.durable && process.env.NODE_ENV === 'production') {
    process.stderr.write(`Write journal is in memory only${journal.error ? `: ${journal.error}` : ''}\n`);
    reportException(new Error('Write journal is in memory only'), { layer: 'journal' });
  }

  // Refuse to start misconfigured rather than serve an unprotected endpoint.
  const configError = oauthConfigError();
  if (configError) {
    process.stderr.write(`Refusing to start: ${configError}\n`);
    process.exit(1);
  }
  try {
    initializeOAuthState();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`Refusing to start: ${message}\n`);
    process.exit(1);
  }

  // One handler for both protocol eras on the same endpoint. A 2026-07-28 request (per-request `_meta` envelope) and a
  // 2025-era request (initialize, then plain JSON-RPC posts) each get a fresh server from the factory, which is closed
  // when its exchange ends; a server serves one exchange at a time, so none is shared between requests.
  // Errors and refused requests are logged server-side only: the detail can carry internal paths, upstream URLs and
  // Shopmonkey error text, none of which should reach an HTTP caller, who gets the SDK's generic JSON-RPC error.
  const logError = (error: Error): void => {
    process.stderr.write(`MCP request error: ${error.message}\n`);
    reportException(error, { layer: 'mcp' });
  };
  const mcpHandler = createMcpHandler(() => createServer(), { legacy: 'stateless', onerror: logError });
  // 4 MiB, stated here rather than left to the adapter's default.
  const serveMcp = toNodeHandler(mcpHandler, { onerror: logError, maxRequestBodySize: 4 * 1024 * 1024 });

  const policy = originPolicy();
  for (const entry of policy.dropped) process.stderr.write(`Ignoring unusable allow-list entry ${entry}\n`);
  const httpServer = createHTTPServer(async (req, res) => {
    const startedAt = Date.now();
    const requestId = randomUUID();
    let logged = false;
    const logCompletion = (): void => {
      if (logged) return;
      logged = true;
      process.stderr.write(`${requestLog(req, res.statusCode, startedAt, requestId)}\n`);
    };
    res.once('finish', logCompletion);
    res.once('close', logCompletion);
    res.setHeader('X-Request-Id', requestId);
    for (const [name, value] of Object.entries(securityHeaders('json'))) res.setHeader(name, value);

    // D3: Health check — Railway / load balancer probes
    // Never calls Shopmonkey. version, commit and the tool count and hash let a probe confirm which build answers.
    if (req.method === 'GET' && (req.url === '/health' || req.url === '/')) {
      const snap = statusSnapshot();
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ status: 'ok', version: snap.version, commit: snap.commit, tools: { listed: snap.catalog.tools.listed, hash: snap.catalog.tools.hash } }));
      return;
    }

    // Railway's deploy gate (railway.json healthcheckPath): a build whose OAuth store or tool list is broken never
    // takes traffic, and the deployment before it keeps serving.
    if (req.method === 'GET' && req.url === '/ready') {
      const tools = statusSnapshot().catalog.tools.listed;
      const ready = oauthReady() && tools > 0;
      res.writeHead(ready ? 200 : 503, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ status: ready ? 'ready' : 'not_ready' }));
      return;
    }

    // OAuth endpoints (discovery, registration, authorize, token) are public
    // by definition — they are how a client obtains credentials.
    try {
      if (await handleOAuth(req, res)) return;
    } catch {
      if (!res.headersSent) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'invalid_request' }));
      }
      return;
    }

    // DNS-rebinding guard: the MCP endpoint answers only its own host and known origins (src/origin.ts).
    const host = typeof req.headers.host === 'string' ? req.headers.host : undefined;
    const origin = typeof req.headers.origin === 'string' ? req.headers.origin : undefined;
    const refusal = originRefusal(host, origin, policy);
    if (refusal) {
      noteOriginRefusal(refusal);
      process.stderr.write(`${JSON.stringify({ requestId, refused: refusal, ...refusalSites(host, origin) })}\n`);
      res.writeHead(403, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'forbidden', error_description: `${refusal}: this server answers only its own address` }));
      return;
    }

    // Everything else requires a valid access token.
    const caller = checkAuth(req, res);
    if (!caller) return;

    try {
      await runAsCaller(caller, () => serveMcp(req, res));
    } catch (err) {
      logError(err instanceof Error ? err : new Error(String(err)));
      if (!res.headersSent) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Internal server error' }));
      }
    }
  });

  httpServer.listen(PORT, () => {
    const addr = httpServer.address();
    const actualPort = typeof addr === 'object' && addr ? addr.port : PORT;
    process.stderr.write(`Shopmonkey MCP HTTP server listening on :${actualPort}\n`);
  });

  // D2: Graceful shutdown with force-kill timeout
  const shutdown = () => {
    // Ends open 2026-07-28 exchanges and streams so the HTTP server can close without waiting for them.
    void mcpHandler.close().catch(() => {});
    httpServer.close(() => {
      closeOAuthState();
      closeJournal();
      void flushTelemetry().finally(() => process.exit(0));
    });
    setTimeout(() => {
      process.stderr.write('Shutdown timeout — forcing exit\n');
      process.exit(1);
    }, 5000).unref();
  };

  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}

main().catch(async (err) => {
  process.stderr.write(`Fatal error: ${err instanceof Error ? err.message : String(err)}\n`);
  reportException(err, { layer: 'startup' });
  await flushTelemetry();
  process.exit(1);
});
