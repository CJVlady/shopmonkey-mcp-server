// Gentle with Shopmonkey, fast when it is down: pacing from its rate-limit headers, a circuit that pauses requests
// after repeated failures, and jittered retries.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { notePace, paceDelay, circuitCheck, noteUpstreamTrouble, noteUpstreamFine, backoff, resetResilience, resilienceStatus } from '../resilience.js';
import { shopmonkeyRequest, resetRateLimitCoolDown } from '../client.js';
import { upstreamEvent, resetTelemetryThrottle } from '../telemetry.js';
import { outcomeOf } from '../journal.js';

const originalFetch = globalThis.fetch;
const savedKey = process.env.SHOPMONKEY_API_KEY;
let fetches = 0;
let reply: () => Response = () => new Response('{}', { status: 200 });

before(() => {
  process.env.SHOPMONKEY_API_KEY = 'fixture-only';
  globalThis.fetch = (async () => { fetches++; return reply(); }) as typeof fetch;
});
after(() => {
  globalThis.fetch = originalFetch;
  if (savedKey === undefined) delete process.env.SHOPMONKEY_API_KEY; else process.env.SHOPMONKEY_API_KEY = savedKey;
});
beforeEach(() => {
  fetches = 0;
  resetRateLimitCoolDown();
  resetResilience();
});

test('pacing: room left means no wait; a nearly spent minute spreads the next requests', () => {
  const t = Date.parse('2026-12-15T12:00:00Z');
  notePace(new Headers({ 'x-ratelimit-limit-minute': '60', 'x-ratelimit-remaining-minute': '40' }), t);
  assert.equal(paceDelay(t), 0);
  notePace(new Headers({ 'x-ratelimit-limit-minute': '60', 'x-ratelimit-remaining-minute': '3' }), t);
  assert.equal(paceDelay(t), 1000, '60 a minute: one per second');
  assert.equal(paceDelay(t + 61_000), 0, 'an old reading no longer slows anything');
  notePace(new Headers({ 'content-type': 'application/json' }), t);
  assert.equal(resilienceStatus(t).pace?.remaining, 3, 'an answer without the headers keeps the last reading');
  resetResilience();
  notePace(new Headers({ 'x-ratelimit-limit': '120', 'x-ratelimit-remaining': '5' }), t);
  assert.equal(paceDelay(t), 500, 'the plain headers count too');
});

test('circuit: five failures in a minute pause requests for 30 seconds, then one request tests Shopmonkey', () => {
  const t = Date.parse('2026-12-15T12:00:00Z');
  for (let i = 0; i < 4; i++) assert.equal(noteUpstreamTrouble(t + i), false);
  assert.deepEqual(circuitCheck(t + 5), { allowed: true });
  assert.equal(noteUpstreamTrouble(t + 5), true, 'the fifth opens it');
  const refused = circuitCheck(t + 10);
  assert.equal(refused.allowed, false);
  assert.equal(resilienceStatus(t + 10).circuit.open, true);
  assert.deepEqual(circuitCheck(t + 31_000), { allowed: true }, 'after the pause one probe goes out');
  assert.equal(circuitCheck(t + 31_001).allowed, false, 'the others wait for its answer');
  assert.equal(noteUpstreamTrouble(t + 32_000), true, 'a failed probe reopens it');
  assert.equal(circuitCheck(t + 33_000).allowed, false);
  assert.deepEqual(circuitCheck(t + 63_000), { allowed: true });
  noteUpstreamFine();
  assert.deepEqual(circuitCheck(t + 63_001), { allowed: true }, 'a good answer closes it');
  assert.equal(resilienceStatus(t + 63_001).circuit.open, false);
});

test('circuit: a probe that never answers does not lock requests out for good', () => {
  const t = Date.parse('2026-12-15T12:00:00Z');
  for (let i = 0; i < 5; i++) noteUpstreamTrouble(t);
  assert.deepEqual(circuitCheck(t + 30_001), { allowed: true });
  assert.equal(circuitCheck(t + 40_000).allowed, false);
  assert.deepEqual(circuitCheck(t + 61_000), { allowed: true }, 'after 30 s another probe may go');
});

test('failures spread over more than a minute do not open the circuit', () => {
  const t = Date.parse('2026-12-15T12:00:00Z');
  for (let i = 0; i < 8; i++) assert.equal(noteUpstreamTrouble(t + i * 20_000), false);
});

test('jittered backoff stays within the exponential step', () => {
  for (let attempt = 0; attempt < 3; attempt++) {
    assert.equal(backoff(attempt, () => 0), 0);
    assert.equal(backoff(attempt, () => 0.999999), Math.round(0.999999 * 1000 * 2 ** attempt));
  }
});

test('through the client: after repeated Shopmonkey outages the next call is refused without being sent', async () => {
  reply = () => new Response('{"success":false}', { status: 503, headers: { 'Retry-After': '0' } });
  for (let i = 0; i < 5; i++) await assert.rejects(shopmonkeyRequest('GET', '/order'));
  const sent = fetches;
  await assert.rejects(shopmonkeyRequest('GET', '/order'), (e: Error & { code?: string }) => e.code === 'circuit_open' && /the request was not run/.test(e.message));
  assert.equal(fetches, sent, 'nothing reached Shopmonkey');
});

test('through the client: a 4xx is an answer, not an outage, and keeps the circuit closed', async () => {
  reply = () => new Response('{"success":false,"message":"not found"}', { status: 404 });
  for (let i = 0; i < 7; i++) await assert.rejects(shopmonkeyRequest('GET', '/order/x'));
  assert.equal(resilienceStatus().circuit.open, false);
});

test('through the client: a nearly spent minute slows the next request', async () => {
  reply = () => new Response('{"success":true,"data":[]}', { status: 200, headers: { 'Content-Type': 'application/json', 'x-ratelimit-limit-minute': '60', 'x-ratelimit-remaining-minute': '1' } });
  await shopmonkeyRequest('GET', '/order');
  const started = Date.now();
  await shopmonkeyRequest('GET', '/order');
  assert.ok(Date.now() - started >= 900, 'about one second apart');
});

test('a refused-before-sending request is neither an alarm nor an uncertain write', () => {
  resetTelemetryThrottle();
  assert.equal(upstreamEvent('GET /order', 503, 'circuit_open', false), null);
  assert.equal(upstreamEvent('GET /order', 429, 'cool_down', false), null);
  assert.match(upstreamEvent('circuit', 503, 'circuit_opened', false)!.message, /paused/);
  assert.equal(outcomeOf(true, [{ method: 'POST', route: 'POST /order', path: '/order', status: 503, ok: false, code: 'circuit_open', access: 'write' }]), 'upstream_error');
});
