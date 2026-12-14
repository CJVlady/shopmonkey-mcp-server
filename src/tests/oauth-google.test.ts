// Google sign-in: the server sends the browser to Google, takes the ID token from Google's token endpoint,
// checks it and the account, and only then issues the client's authorization code. A local stand-in plays
// Google (its own RSA key, JWKS and token endpoint), so every refusal can be driven.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { createHash, generateKeyPairSync, sign as rsaSign, type KeyObject } from 'node:crypto';
import { createServer, type Server } from 'node:http';

const resource = 'https://bridge.example.com';
const redirect = 'https://claude.ai/api/mcp/auth_callback';
const verifier = 'v'.repeat(43);
const challenge = createHash('sha256').update(verifier).digest('base64url');
const GOOGLE_CLIENT = 'test-client.apps.googleusercontent.com';

const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const { privateKey: strangerKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const jwk = { ...(publicKey.export({ format: 'jwk' }) as Record<string, unknown>), kid: 'k1', alg: 'RS256', use: 'sig' };

// What the stand-in Google returns for the next token request.
let nextClaims: Record<string, unknown> = {};
let nextKey: KeyObject = privateKey;
let nextKid = 'k1';
let lastTokenRequest: URLSearchParams | null = null;

const b64u = (v: string | Buffer): string => Buffer.from(v).toString('base64url');
function idToken(claims: Record<string, unknown>, key: KeyObject, kid: string): string {
  const head = b64u(JSON.stringify({ alg: 'RS256', kid, typ: 'JWT' }));
  const body = b64u(JSON.stringify(claims));
  return `${head}.${body}.${rsaSign('RSA-SHA256', Buffer.from(`${head}.${body}`), key).toString('base64url')}`;
}

let google: Server;
let child: ChildProcess;
let base: string;
let clientId: string;

before(async () => {
  google = createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      res.setHeader('Content-Type', 'application/json');
      if (req.url === '/certs') { res.end(JSON.stringify({ keys: [jwk] })); return; }
      if (req.url === '/token') {
        lastTokenRequest = new URLSearchParams(raw);
        res.end(JSON.stringify({ id_token: idToken(nextClaims, nextKey, nextKid), access_token: 'unused' }));
        return;
      }
      res.statusCode = 404;
      res.end('{}');
    });
  });
  await new Promise<void>((r) => google.listen(0, r));
  const g = `http://127.0.0.1:${(google.address() as { port: number }).port}`;

  child = spawn(process.execPath, ['dist/http.js'], {
    env: {
      ...process.env, NODE_ENV: 'test', OAUTH_STATE_PATH: '', PORT: '0', SHOPMONKEY_API_KEY: 'test-only',
      OAUTH_SIGNING_SECRET: 's'.repeat(48), OAUTH_PASSWORD: '', EXTERNAL_URL: resource, MCP_ENABLE_WRITES: 'false',
      GOOGLE_CLIENT_ID: GOOGLE_CLIENT, GOOGLE_CLIENT_SECRET: 'test-secret', OWNER_EMAILS: 'CJ@nw-motors.com',
      GOOGLE_AUTH_URL: `${g}/auth`, GOOGLE_TOKEN_URL: `${g}/token`, GOOGLE_JWKS_URL: `${g}/certs`,
    },
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  const port = await new Promise<string>((resolve, reject) => {
    const timer = setTimeout(() => reject(Error('startup timeout')), 5000);
    child.stderr!.on('data', (d) => { const m = String(d).match(/listening on :(\d+)/); if (m) { clearTimeout(timer); resolve(m[1]); } });
    child.on('exit', () => { clearTimeout(timer); reject(Error('startup failed')); });
  });
  base = `http://localhost:${port}`;
  const r = await post('/register', { redirect_uris: [redirect], client_name: 'Google sign-in test' });
  clientId = (await r.json()).client_id;
});

after(() => { child?.kill(); google?.close(); });

function post(path: string, body: unknown) {
  return fetch(base + path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), redirect: 'manual' });
}

/** GET /authorize -> the redirect to Google; returns the state and nonce the server put on it. */
async function startSignIn(): Promise<{ state: string; nonce: string; to: URL }> {
  const q = new URLSearchParams({ client_id: clientId, redirect_uri: redirect, response_type: 'code', code_challenge: challenge, code_challenge_method: 'S256', resource, state: 'client-state' });
  const r = await fetch(`${base}/authorize?${q}`, { redirect: 'manual' });
  assert.equal(r.status, 302);
  const to = new URL(r.headers.get('location')!);
  return { state: to.searchParams.get('state')!, nonce: to.searchParams.get('nonce')!, to };
}

const goodClaims = (nonce: string): Record<string, unknown> => ({
  iss: 'https://accounts.google.com', aud: GOOGLE_CLIENT, sub: '123', email: 'cj@nw-motors.com', email_verified: true,
  nonce, iat: Math.floor(Date.now() / 1000), exp: Math.floor(Date.now() / 1000) + 300,
});

async function finish(state: string, claims: Record<string, unknown>, key = privateKey, kid = 'k1') {
  nextClaims = claims; nextKey = key; nextKid = kid;
  return fetch(`${base}/oauth/google/callback?${new URLSearchParams({ code: 'google-code', state })}`, { redirect: 'manual' });
}

test('authorize sends the browser to Google with the callback, nonce and owner hint', async () => {
  const { to, nonce, state } = await startSignIn();
  assert.equal(to.pathname, '/auth');
  assert.equal(to.searchParams.get('client_id'), GOOGLE_CLIENT);
  assert.equal(to.searchParams.get('redirect_uri'), `${resource}/oauth/google/callback`);
  assert.equal(to.searchParams.get('scope'), 'openid email');
  assert.equal(to.searchParams.get('login_hint'), 'cj@nw-motors.com');
  assert.ok(nonce.length >= 16 && state.length > 20);
});

test('the allowed Google account gets a code that works end to end', async () => {
  const { state, nonce } = await startSignIn();
  const r = await finish(state, goodClaims(nonce));
  assert.equal(r.status, 302);
  const back = new URL(r.headers.get('location')!);
  assert.equal(back.origin + back.pathname, redirect);
  assert.equal(back.searchParams.get('state'), 'client-state');
  assert.equal(lastTokenRequest?.get('client_secret'), 'test-secret');
  assert.equal(lastTokenRequest?.get('redirect_uri'), `${resource}/oauth/google/callback`);
  const t = await post('/token', { grant_type: 'authorization_code', client_id: clientId, redirect_uri: redirect, code: back.searchParams.get('code'), code_verifier: verifier });
  assert.equal(t.status, 200);
  const { access_token: access } = await t.json();
  const list = await fetch(`${base}/`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', Authorization: `Bearer ${access}` },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
  });
  assert.equal(list.status, 200);
  assert.match(await list.text(), /get_api_data/);
});

for (const [name, change, key, kid] of [
  ['another Google account', { email: 'someone@gmail.com' }, privateKey, 'k1'],
  ['an unverified email', { email_verified: false }, privateKey, 'k1'],
  ['a token for another app', { aud: 'other.apps.googleusercontent.com' }, privateKey, 'k1'],
  ['a token from another issuer', { iss: 'https://evil.example.com' }, privateKey, 'k1'],
  ['an expired token', { exp: Math.floor(Date.now() / 1000) - 10 }, privateKey, 'k1'],
  ['a replayed nonce', { nonce: 'not-this-request' }, privateKey, 'k1'],
  ['a token signed by another key', {}, strangerKey, 'k1'],
  ['an unknown key id', {}, privateKey, 'k-unknown'],
] as const) {
  test(`refuses ${name}`, async () => {
    const { state, nonce } = await startSignIn();
    const r = await finish(state, { ...goodClaims(nonce), ...change }, key, kid);
    assert.equal(r.status, 403);
    assert.equal(r.headers.get('location'), null);
  });
}

test('refuses a tampered or missing state', async () => {
  const { state, nonce } = await startSignIn();
  assert.equal((await finish(state.slice(0, -2) + 'xx', goodClaims(nonce))).status, 400);
  assert.equal((await fetch(`${base}/oauth/google/callback?code=x`, { redirect: 'manual' })).status, 400);
});

test('password sign-in is off when Google is configured', async () => {
  const r = await post('/authorize', { client_id: clientId, redirect_uri: redirect, response_type: 'code', code_challenge: challenge, code_challenge_method: 'S256', resource, password: 'p'.repeat(32) });
  assert.equal(r.status, 405);
  assert.equal(r.headers.get('location'), null);
});
