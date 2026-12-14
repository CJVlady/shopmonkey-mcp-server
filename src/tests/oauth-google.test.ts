// Google sign-in: the server sends the browser to Google, Google posts the ID token back (form_post, no client
// secret), the server checks it and the account, the owner approves the client, and only then is the client's
// authorization code issued. A local stand-in plays Google's keys, so every refusal can be driven.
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
let jwksBroken = false;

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
let googleBase: string;

function serverEnv(overrides: Record<string, string> = {}): NodeJS.ProcessEnv {
  return {
    ...process.env, NODE_ENV: 'test', OAUTH_STATE_PATH: '', PORT: '0', SHOPMONKEY_API_KEY: 'test-only',
    OAUTH_SIGNING_SECRET: 's'.repeat(48), OAUTH_PASSWORD: '', EXTERNAL_URL: resource, MCP_ENABLE_WRITES: 'false',
    GOOGLE_CLIENT_ID: GOOGLE_CLIENT, OWNER_EMAILS: 'CJ@nw-motors.com',
    GOOGLE_AUTH_URL: `${googleBase}/auth`, GOOGLE_JWKS_URL: `${googleBase}/certs`,
    ...overrides,
  };
}

async function startServer(env: NodeJS.ProcessEnv): Promise<{ proc: ChildProcess; url: string }> {
  const proc = spawn(process.execPath, ['dist/http.js'], { env, stdio: ['ignore', 'ignore', 'pipe'] });
  const port = await new Promise<string>((resolve, reject) => {
    const timer = setTimeout(() => reject(Error('startup timeout')), 5000);
    proc.stderr!.on('data', (d) => { const m = String(d).match(/listening on :(\d+)/); if (m) { clearTimeout(timer); resolve(m[1]); } });
    proc.on('exit', () => { clearTimeout(timer); reject(Error('startup failed')); });
  });
  return { proc, url: `http://localhost:${port}` };
}

before(async () => {
  google = createServer((req, res) => {
    res.setHeader('Content-Type', 'application/json');
    if (req.url === '/certs') { res.end(jwksBroken ? 'not json' : JSON.stringify({ keys: [jwk] })); return; }
    res.statusCode = 404;
    res.end('{}');
  });
  await new Promise<void>((r) => google.listen(0, r));
  googleBase = `http://127.0.0.1:${(google.address() as { port: number }).port}`;
  const started = await startServer(serverEnv());
  child = started.proc;
  base = started.url;
  const r = await post('/register', { redirect_uris: [redirect], client_name: 'Google sign-in test' });
  clientId = (await r.json()).client_id;
});

after(() => { child?.kill(); google?.close(); });

function post(path: string, body: unknown) {
  return fetch(base + path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), redirect: 'manual' });
}

/** GET /authorize -> the redirect to Google; returns the state and nonce the server put on it. */
async function startSignIn(cid = clientId, ru = redirect): Promise<{ state: string; nonce: string; to: URL }> {
  const q = new URLSearchParams({ client_id: cid, redirect_uri: ru, response_type: 'code', code_challenge: challenge, code_challenge_method: 'S256', resource, state: 'client-state' });
  const r = await fetch(`${base}/authorize?${q}`, { redirect: 'manual' });
  assert.equal(r.status, 302);
  const to = new URL(r.headers.get('location')!);
  return { state: to.searchParams.get('state')!, nonce: to.searchParams.get('nonce')!, to };
}

const goodClaims = (nonce: string): Record<string, unknown> => ({
  iss: 'https://accounts.google.com', aud: GOOGLE_CLIENT, sub: '123', email: 'cj@nw-motors.com', email_verified: true,
  nonce, iat: Math.floor(Date.now() / 1000), exp: Math.floor(Date.now() / 1000) + 300,
});

/** Plays Google's form_post: the browser posts the signed ID token and the state back to the callback. */
async function finish(state: string, claims: Record<string, unknown>, key = privateKey, kid = 'k1') {
  return fetch(`${base}/oauth/google/callback`, {
    method: 'POST', redirect: 'manual', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ id_token: idToken(claims, key, kid), state }),
  });
}

/** Signs in as the owner and returns the consent page and its approval token. */
async function consent(cid = clientId, ru = redirect): Promise<{ page: string; approval: string }> {
  const { state, nonce } = await startSignIn(cid, ru);
  const r = await finish(state, goodClaims(nonce));
  assert.equal(r.status, 200);
  assert.equal(r.headers.get('location'), null);
  const page = await r.text();
  const approval = page.match(/name="approval" value="([^"]+)"/)![1].replace(/&#(\d+);/g, (_, c) => String.fromCharCode(Number(c)));
  return { page, approval };
}

function approve(approval: string) {
  return fetch(`${base}/oauth/google/approve`, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ approval }), redirect: 'manual' });
}

async function tokensFor(approval: string): Promise<{ access_token: string; refresh_token: string }> {
  const r = await approve(approval);
  assert.equal(r.status, 302);
  const back = new URL(r.headers.get('location')!);
  assert.equal(back.origin + back.pathname, redirect);
  assert.equal(back.searchParams.get('state'), 'client-state');
  const t = await post('/token', { grant_type: 'authorization_code', client_id: clientId, redirect_uri: redirect, code: back.searchParams.get('code'), code_verifier: verifier });
  assert.equal(t.status, 200);
  return t.json();
}

test('authorize sends the browser to Google with the callback and a nonce', async () => {
  const { to, nonce, state } = await startSignIn();
  assert.equal(to.pathname, '/auth');
  assert.equal(to.searchParams.get('client_id'), GOOGLE_CLIENT);
  assert.equal(to.searchParams.get('redirect_uri'), `${resource}/oauth/google/callback`);
  assert.equal(to.searchParams.get('scope'), 'openid email');
  assert.equal(to.searchParams.get('response_type'), 'id_token');
  assert.equal(to.searchParams.get('response_mode'), 'form_post');
  assert.equal(to.searchParams.get('login_hint'), null, 'the owner address is not handed out');
  assert.ok(nonce.length >= 16 && state.length > 20);
});

test('the allowed account approves the client on a consent page, and the code works end to end', async () => {
  const { page, approval } = await consent();
  assert.match(page, /claude\.ai/);
  assert.doesNotMatch(page, /is not Claude or ChatGPT/);
  const { access_token: access } = await tokensFor(approval);
  const list = await fetch(`${base}/`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', Authorization: `Bearer ${access}` },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
  });
  assert.equal(list.status, 200);
  assert.match(await list.text(), /get_api_data/);
});

test('a client on a foreign host is named with a warning and gets nothing without Allow', async () => {
  const evil = 'https://evil.example/cb';
  const reg = await post('/register', { redirect_uris: [evil], client_name: 'Look-alike' });
  const evilClient = (await reg.json()).client_id;
  const { page } = await consent(evilClient, evil);
  assert.match(page, /evil\.example is not Claude or ChatGPT/);
  assert.doesNotMatch(page, /code=/);
});

test('the consent page lets its form end at the client and shows a cleaned, short client name', async () => {
  const reg = await post('/register', { redirect_uris: [redirect], client_name: 'Claude\u202e verified ' + 'x'.repeat(200) });
  const named = (await reg.json()).client_id;
  const { state, nonce } = await startSignIn(named, redirect);
  const r = await finish(state, goodClaims(nonce));
  assert.match(r.headers.get('content-security-policy') ?? '', /form-action 'self' https:\/\/claude\.ai/);
  const page = await r.text();
  assert.doesNotMatch(page, /\u202e/);
  const name = page.match(/calls itself "([^"]*)"/)![1];
  assert.ok(name.length <= 60, `name shown with ${name.length} characters`);
  assert.match(page, /Allow only if you started this connection yourself just now/);
});

test('password-era tokens stop renewing once Google sign-in is on', async () => {
  const old = await startServer(serverEnv({ GOOGLE_CLIENT_ID: '', OAUTH_PASSWORD: 'p'.repeat(32) }));
  try {
    const reg = await fetch(`${old.url}/register`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ redirect_uris: [redirect] }) });
    const cid = (await reg.json()).client_id;
    const a = await fetch(`${old.url}/authorize`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, redirect: 'manual', body: JSON.stringify({ client_id: cid, redirect_uri: redirect, response_type: 'code', code_challenge: challenge, code_challenge_method: 'S256', resource, password: 'p'.repeat(32) }) });
    const code = new URL(a.headers.get('location')!).searchParams.get('code');
    const t = await fetch(`${old.url}/token`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ grant_type: 'authorization_code', client_id: cid, redirect_uri: redirect, code, code_verifier: verifier }) });
    const { refresh_token: refresh } = await t.json();
    const r = await post('/token', { grant_type: 'refresh_token', refresh_token: refresh, client_id: cid });
    assert.equal(r.status, 400);
  } finally {
    old.proc.kill();
  }
});

test('a tampered approval is refused', async () => {
  const { approval } = await consent();
  const r = await approve(approval.slice(0, -2) + 'xx');
  assert.equal(r.status, 400);
  assert.equal(r.headers.get('location'), null);
});

test('an account removed from OWNER_EMAILS loses access at the next refresh', async () => {
  const { approval } = await consent();
  const { refresh_token: refresh } = await tokensFor(approval);
  const second = await startServer(serverEnv({ OWNER_EMAILS: 'someone-else@nw-motors.com' }));
  try {
    const r = await fetch(`${second.url}/token`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ grant_type: 'refresh_token', refresh_token: refresh, client_id: clientId }) });
    assert.equal(r.status, 400);
  } finally {
    second.proc.kill();
  }
});

test('Google cancelling the sign-in gives no code', async () => {
  const { state } = await startSignIn();
  const r = await fetch(`${base}/oauth/google/callback?${new URLSearchParams({ error: 'access_denied', state })}`, { redirect: 'manual' });
  assert.equal(r.status, 403);
  assert.equal(r.headers.get('location'), null);
});

test('unreadable Google signing keys refuse the sign-in with a page', async () => {
  // A fresh server has no cached keys, so its first key fetch meets the broken endpoint.
  jwksBroken = true;
  const fresh = await startServer(serverEnv());
  try {
    const reg = await fetch(`${fresh.url}/register`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ redirect_uris: [redirect] }) });
    const cid = (await reg.json()).client_id;
    const q = new URLSearchParams({ client_id: cid, redirect_uri: redirect, response_type: 'code', code_challenge: challenge, code_challenge_method: 'S256', resource });
    const to = new URL((await fetch(`${fresh.url}/authorize?${q}`, { redirect: 'manual' })).headers.get('location')!);
    const r = await fetch(`${fresh.url}/oauth/google/callback`, {
      method: 'POST', redirect: 'manual', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ id_token: idToken(goodClaims(to.searchParams.get('nonce')!), privateKey, 'k1'), state: to.searchParams.get('state')! }),
    });
    assert.equal(r.status, 403);
    assert.match(await r.text(), /signing keys could not be read/);
  } finally {
    jwksBroken = false;
    fresh.proc.kill();
  }
});

test('the server refuses to start with Google on and no allowed accounts', async () => {
  await assert.rejects(startServer(serverEnv({ OWNER_EMAILS: '' })), /startup failed/);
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
