import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as webhooks from '../tools/webhooks.js';
import * as api from '../tools/api.js';
import { resetRateLimitCoolDown, shopmonkeyRequestWithMeta } from '../client.js';

// Synthetic values only. Every provider request is intercepted below.
const secret = 'fixture-signing-value';
const originalFetch = globalThis.fetch;
const originalKey = process.env.SHOPMONKEY_API_KEY;
const originalCompany = process.env.SHOPMONKEY_COMPANY_ID;
const originalLocation = process.env.SHOPMONKEY_LOCATION_ID;
let requests: Array<{ url: string; init: RequestInit | undefined }>;

function respond(data: unknown, meta?: Record<string, unknown>) {
  globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    requests.push({ url: String(url), init });
    return Response.json({ success: true, data, ...(meta ? { meta } : {}) });
  }) as typeof fetch;
}

function restore(name: string, value: string | undefined) {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}

beforeEach(() => {
  requests = [];
  resetRateLimitCoolDown();
  process.env.SHOPMONKEY_API_KEY = 'fixture-provider-key';
  delete process.env.SHOPMONKEY_COMPANY_ID;
  delete process.env.SHOPMONKEY_LOCATION_ID;
  globalThis.fetch = (async () => { throw new Error('Unexpected provider request in offline fixture'); }) as typeof fetch;
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  restore('SHOPMONKEY_API_KEY', originalKey);
  restore('SHOPMONKEY_COMPANY_ID', originalCompany);
  restore('SHOPMONKEY_LOCATION_ID', originalLocation);
});

describe('Provider credential response redaction', () => {
  it('get_webhook omits signing secrets and preserves operational fields', async () => {
    const safe = { id: 'hook-fixture', name: 'Fixture hook', url: 'https://example.invalid/hook',
      enabled: true, version: '3', triggers: ['Order', 'Vehicle'], error: false };
    respond({ ...safe, secret, signing_secret: secret });
    const result = await webhooks.handlers.get_webhook({ id: safe.id });
    assert.deepEqual(JSON.parse(result.content[0].text), safe);
    assert.equal(requests.length, 1);
    assert.equal(requests[0].init?.method, 'GET');
  });

  it('list_webhooks removes secrets from every row and nested arrays', async () => {
    respond([{ id: 'hook-one', secret, settings: [{ Shared_Secret: secret, enabled: false }] },
      { id: 'hook-two', SECRET: { nested: secret }, settings: [[{ hmacSecret: secret, version: 3 }]] }]);
    const result = await webhooks.handlers.list_webhooks({ limit: 2, skip: 0 });
    assert.deepEqual(JSON.parse(result.content[0].text), [
      { id: 'hook-one', settings: [{ enabled: false }] }, { id: 'hook-two', settings: [[{ version: 3 }]] },
    ]);
    assert.equal(requests.length, 1);
    assert.equal(new URL(requests[0].url).searchParams.get('limit'), '2');
  });

  it('generic reads redact nested credential fields and metadata without losing paging or authorization data', async () => {
    respond({ id: 'order-fixture', authorized: true, authorizationStatus: 'Authorized',
      authorization: { id: 'approval-fixture', approved: true }, key: 'business-reference',
      integrations: [{ clientSecret: secret, access_token: secret, 'X-API-Key': secret,
        headers: { Authorization: 'Bearer fixture-header', Cookie: 'fixture-cookie' },
        nested: [[{ private_key: secret, password: secret, credentials: { value: secret }, amount: 125 }]] }] },
    { total: 1, hasMore: false, nextCursor: 'ordinary-page-cursor', token: secret });
    const result = await api.handlers.get_api_data({ routeId: 'GET /order/:id', pathParams: { id: 'order-fixture' } });
    assert.equal(result.isError, undefined);
    const parsed = JSON.parse(result.content[0].text);
    assert.deepEqual(parsed.data, { id: 'order-fixture', authorized: true, authorizationStatus: 'Authorized',
      authorization: { id: 'approval-fixture', approved: true }, key: 'business-reference',
      integrations: [{ headers: {}, nested: [[{ amount: 125 }]] }] });
    assert.deepEqual(parsed.meta, { total: 1, hasMore: false, nextCursor: 'ordinary-page-cursor' });
    assert.equal(requests.length, 1);
  });

  it('credential fields are withheld regardless of their JSON value type', async () => {
    respond([{ id: 'one', secret: null }, { id: 'two', secret: false }, { id: 'three', secret: 0 },
      { id: 'four', secret: ['fixture-value'] }, { id: 'five', secret: { nested: 'fixture-value' } }]);
    const result = await webhooks.handlers.list_webhooks({});
    assert.deepEqual(JSON.parse(result.content[0].text), ['one', 'two', 'three', 'four', 'five'].map(id => ({ id })));
  });

  for (const operation of ['create_webhook', 'update_webhook'] as const) {
    it(`${operation} keeps the supplied secret in its request body but omits it from the response`, async () => {
      const input = Object.freeze({ ...(operation === 'update_webhook' ? { id: 'hook-fixture' } : {}),
        name: 'Fixture hook', url: 'https://example.invalid/hook', triggers: ['Order'], secret, enabled: false });
      respond({ id: 'hook-fixture', secret, enabled: false });
      const result = await webhooks.handlers[operation](input);
      assert.deepEqual(JSON.parse(result.content[0].text), { id: 'hook-fixture', enabled: false });
      assert.equal(requests.length, 1);
      assert.equal(requests[0].init?.method, operation === 'create_webhook' ? 'POST' : 'PUT');
      assert.deepEqual(JSON.parse(String(requests[0].init?.body)), {
        name: input.name, url: input.url, triggers: input.triggers, secret, enabled: false,
      });
      assert.equal(input.secret, secret);
      assert.equal((requests[0].init?.headers as Record<string, string>).Authorization, 'Bearer fixture-provider-key');
    });
  }

  it('a generic write preserves its body and executed outcome while redacting returned credentials', async () => {
    const body = Object.freeze({ name: 'Fixture hook', url: 'https://example.invalid/hook', triggers: ['Order'], secret });
    respond({ id: 'hook-fixture', secret, enabled: true });
    const result = await api.handlers.execute_api_write({ routeId: 'POST /webhook', body, confirm: true });
    assert.equal(result.isError, undefined);
    const parsed = JSON.parse(result.content[0].text);
    assert.equal(parsed.executed, true);
    assert.deepEqual(parsed.data, { id: 'hook-fixture', enabled: true });
    assert.equal(requests.length, 1);
    assert.deepEqual(JSON.parse(String(requests[0].init?.body)), body);
    assert.equal(body.secret, secret);
  });

  it('empty read and write answers still redact metadata without inventing data', async () => {
    respond(null, { hasMore: false, refresh_token: secret });
    const read = await shopmonkeyRequestWithMeta('GET', '/vehicle/vin/fixture', undefined, undefined, { emptyReadIsAnswer: true });
    assert.deepEqual(read, { data: null, meta: { hasMore: false } });
    const write = await shopmonkeyRequestWithMeta('POST', '/webhook', { name: 'fixture' }, undefined, { allowEmptyData: true });
    assert.deepEqual(write, { data: null, meta: { hasMore: false } });
    assert.equal(requests.length, 2);
  });

  it('a successful no-content write still returns its original empty result', async () => {
    globalThis.fetch = (async () => new Response(null, { status: 204 })) as typeof fetch;
    assert.deepEqual(await shopmonkeyRequestWithMeta('DELETE', '/webhook/hook-fixture'), { data: undefined });
  });

  it('redaction copies the response and cannot mutate provider objects or pollute object prototypes', async () => {
    const row = JSON.parse('{"id":"order-fixture","__proto__":{"secret":"fixture-signing-value","safe":true},"constructor":{"prototype":{"api_key":"fixture-signing-value","safe":false}},"items":[null,0,false,"ordinary text"]}');
    Object.freeze(row.__proto__); Object.freeze(row.constructor.prototype); Object.freeze(row.constructor); Object.freeze(row.items); Object.freeze(row);
    const envelope = Object.freeze({ success: true, data: row });
    globalThis.fetch = (async () => {
      const response = Response.json({ success: true, data: {} });
      response.json = async () => envelope;
      return response;
    }) as typeof fetch;
    const { data } = await shopmonkeyRequestWithMeta<Record<string, unknown>>('GET', '/order/order-fixture');
    assert.notStrictEqual(data, row);
    assert.equal(row.__proto__.secret, secret);
    assert.equal(row.constructor.prototype.api_key, secret);
    assert.deepEqual(data, JSON.parse('{"id":"order-fixture","__proto__":{"safe":true},"constructor":{"prototype":{"safe":false}},"items":[null,0,false,"ordinary text"]}'));
    assert.equal(Object.getPrototypeOf(data), Object.prototype);
    assert.equal(Object.hasOwn(Object.prototype, 'safe'), false);
  });
});
