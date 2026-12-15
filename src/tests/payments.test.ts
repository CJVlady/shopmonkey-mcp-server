import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';

import * as payments from '../tools/payments.js';

const originalFetch = globalThis.fetch;
const originalLocationId = process.env.SHOPMONKEY_LOCATION_ID;

type MockResponse = { status?: number; headers?: Record<string, string>; body?: unknown };
let mockResponses: MockResponse[] = [];
let capturedRequests: Array<{ url: string; method: string; headers: Record<string, string>; body?: string }> = [];

function setupMock(responses: MockResponse | MockResponse[]) {
  mockResponses = Array.isArray(responses) ? [...responses] : [responses];
  capturedRequests = [];
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const method = init?.method ?? 'GET';
    const headers = Object.fromEntries(
      init?.headers instanceof Headers
        ? init.headers.entries()
        : Object.entries((init?.headers ?? {}) as Record<string, string>)
    );
    const body = init?.body ? String(init.body) : undefined;
    capturedRequests.push({ url, method, headers, body });
    const mock = mockResponses.shift() ?? { status: 200, body: { success: true, data: {} } };
    const responseHeaders = new Headers(mock.headers ?? {});
    if (!responseHeaders.has('content-length') && mock.body !== undefined)
      responseHeaders.set('content-length', String(JSON.stringify(mock.body).length));
    return new Response(mock.body !== undefined ? JSON.stringify(mock.body) : null, { status: mock.status ?? 200, headers: responseHeaders });
  }) as typeof fetch;
}

function mockSuccess(data: unknown): MockResponse {
  return { status: 200, body: { success: true, data } };
}

// ─── list_payments ────────────────────────────────────────────────────────────

describe('list_payments', () => {
  beforeEach(() => { process.env.SHOPMONKEY_API_KEY = 'test-key-123'; delete process.env.SHOPMONKEY_LOCATION_ID; });
  afterEach(() => { globalThis.fetch = originalFetch; delete process.env.SHOPMONKEY_API_KEY; if (originalLocationId) process.env.SHOPMONKEY_LOCATION_ID = originalLocationId; });

  it('sends POST /integration/payment/search when called with no args', async () => {
    setupMock(mockSuccess([]));
    const result = await payments.handlers.list_payments({});
    assert.equal(capturedRequests[0].method, 'POST');
    assert.ok(capturedRequests[0].url.endsWith('/integration/payment/search'));
    assert.ok(!result.isError);
  });

  it('passes orderId in the search where body', async () => {
    setupMock(mockSuccess([]));
    await payments.handlers.list_payments({ orderId: 'ord-1' });
    assert.deepEqual(JSON.parse(capturedRequests[0].body!), { where: { orderId: 'ord-1' } });
  });

  it('passes limit and skip for pagination', async () => {
    setupMock(mockSuccess([]));
    await payments.handlers.list_payments({ limit: 10, skip: 20 });
    assert.deepEqual(JSON.parse(capturedRequests[0].body!), { where: {}, limit: 10, skip: 20 });
  });

  it('injects SHOPMONKEY_LOCATION_ID env var when no locationId arg is provided', async () => {
    process.env.SHOPMONKEY_LOCATION_ID = 'loc-from-env';
    setupMock(mockSuccess([]));
    await payments.handlers.list_payments({});
    assert.deepEqual(JSON.parse(capturedRequests[0].body!), { where: { locationId: 'loc-from-env' } });
  });

  it('does not override an explicit locationId with the env var', async () => {
    process.env.SHOPMONKEY_LOCATION_ID = 'loc-from-env';
    setupMock(mockSuccess([]));
    await payments.handlers.list_payments({ locationId: 'loc-explicit' });
    assert.deepEqual(JSON.parse(capturedRequests[0].body!), { where: { locationId: 'loc-explicit' } });
  });
});

// ─── get_payment ──────────────────────────────────────────────────────────────

describe('get_payment', () => {
  beforeEach(() => { process.env.SHOPMONKEY_API_KEY = 'test-key-123'; });
  afterEach(() => { globalThis.fetch = originalFetch; delete process.env.SHOPMONKEY_API_KEY; });

  it('searches payments by id', async () => {
    setupMock(mockSuccess([{ id: 'pay-1', amountCents: 15050 }]));
    const result = await payments.handlers.get_payment({ id: 'pay-1' });
    assert.equal(capturedRequests[0].method, 'POST');
    assert.ok(capturedRequests[0].url.endsWith('/integration/payment/search'));
    assert.deepEqual(JSON.parse(capturedRequests[0].body!), { limit: 1, where: { id: 'pay-1' } });
    assert.ok(!result.isError);
  });

  it('returns the payment data as JSON text', async () => {
    setupMock(mockSuccess([{ id: 'pay-1', amountCents: 15050, method: 'cash' }]));
    const result = await payments.handlers.get_payment({ id: 'pay-1' });
    const parsed = JSON.parse(result.content[0].text);
    assert.equal(parsed.amountCents, 15050);
    assert.equal(parsed.method, 'cash');
  });

  it('returns an error when id is missing', async () => {
    const result = await payments.handlers.get_payment({});
    assert.ok(result.isError);
    assert.ok(result.content[0].text.includes('id is required'));
  });
});

// ─── create_payment ───────────────────────────────────────────────────────────

describe('create_payment', () => {
  beforeEach(() => { process.env.SHOPMONKEY_API_KEY = 'test-key-123'; });
  afterEach(() => { globalThis.fetch = originalFetch; delete process.env.SHOPMONKEY_API_KEY; });

  it('sends the documented POST /integration/payment/manual/charge with required fields', async () => {
    setupMock(mockSuccess({ id: 'pay-new' }));
    const result = await payments.handlers.create_payment({ orderId: 'ord-1', amountCents: 15050 , confirm: true });
    assert.equal(capturedRequests[0].method, 'POST');
    assert.ok(capturedRequests[0].url.endsWith('/integration/payment/manual/charge'));
    const body = JSON.parse(capturedRequests[0].body!);
    assert.equal(body.orderId, 'ord-1');
    assert.equal(body.amountCents, 15050);
    assert.equal(body.paymentType, 'Other');
    assert.equal(body.provider, 'Manual', 'the live API requires provider: Manual (docs/LIVE-ACCEPTANCE.md)');
    assert.ok(!Number.isNaN(Date.parse(body.recordedDate)));
    assert.ok(!result.isError);
  });

  it('maps the legacy method and notes to paymentType and note', async () => {
    setupMock(mockSuccess({ id: 'pay-new' }));
    await payments.handlers.create_payment({ orderId: 'ord-1', amountCents: 5000, method: 'credit_card', notes: 'Visa ending 4242' , confirm: true });
    const body = JSON.parse(capturedRequests[0].body!);
    assert.equal(body.paymentType, 'Card');
    assert.equal(body.note, 'Visa ending 4242');
    assert.equal(body.method, undefined);
    assert.equal(body.notes, undefined);
  });

  it('accepts a documented paymentType and recordedDate', async () => {
    setupMock(mockSuccess({ id: 'pay-new' }));
    await payments.handlers.create_payment({ orderId: 'ord-1', amountCents: 5000, paymentType: 'Reconditioning', recordedDate: '2026-12-14T15:00:00-06:00' , confirm: true });
    const body = JSON.parse(capturedRequests[0].body!);
    assert.equal(body.paymentType, 'Reconditioning');
    assert.equal(body.recordedDate, '2026-12-14T15:00:00-06:00');
  });

  it('rejects an unknown paymentType or method without calling Shopmonkey', async () => {
    setupMock(mockSuccess({ id: 'pay-new' }));
    const bad = await payments.handlers.create_payment({ orderId: 'ord-1', amountCents: 5000, paymentType: 'Bitcoin' , confirm: true });
    const legacy = await payments.handlers.create_payment({ orderId: 'ord-1', amountCents: 5000, method: 'barter' , confirm: true });
    assert.ok(bad.isError && legacy.isError);
    assert.equal(capturedRequests.length, 0);
  });

  it('refuses to record money without confirm: true', async () => {
    setupMock(mockSuccess({ id: 'pay-new' }));
    const result = await payments.handlers.create_payment({ orderId: 'ord-1', amountCents: 5000 });
    assert.ok(result.isError);
    assert.match(result.content[0].text, /confirm: true/);
    assert.equal(capturedRequests.length, 0);
  });

  it('returns an error when orderId is missing', async () => {
    const result = await payments.handlers.create_payment({ amountCents: 5000 });
    assert.ok(result.isError);
    assert.ok(result.content[0].text.includes('orderId is required'));
  });

  it('returns an error when amountCents is missing', async () => {
    const result = await payments.handlers.create_payment({ orderId: 'ord-1' });
    assert.ok(result.isError);
    assert.ok(result.content[0].text.includes('amountCents is required'));
  });

  it('rejects decimal amountCents (guard against dollars-instead-of-cents bug)', async () => {
    const result = await payments.handlers.create_payment({ orderId: 'ord-1', amountCents: 150.50 });
    assert.ok(result.isError);
    assert.ok(result.content[0].text.includes('positive integer'));
  });

  it('rejects zero amountCents', async () => {
    const result = await payments.handlers.create_payment({ orderId: 'ord-1', amountCents: 0 });
    assert.ok(result.isError);
    assert.ok(result.content[0].text.includes('positive integer'));
  });

  it('rejects negative amountCents', async () => {
    const result = await payments.handlers.create_payment({ orderId: 'ord-1', amountCents: -500 });
    assert.ok(result.isError);
    assert.ok(result.content[0].text.includes('positive integer'));
  });

  it('rejects unknown fields (pickFields security)', async () => {
    setupMock(mockSuccess({ id: 'pay-new' }));
    await payments.handlers.create_payment({ orderId: 'ord-1', amountCents: 5000, hackerField: 'bad' , confirm: true });
    const body = JSON.parse(capturedRequests[0].body!);
    assert.equal(body.hackerField, undefined);
  });
});

// ─── record_internal_payment ──────────────────────────────────────────────────

describe('record_internal_payment', () => {
  beforeEach(() => { process.env.SHOPMONKEY_API_KEY = 'test-key-123'; process.env.SHOPMONKEY_LOCATION_ID = 'loc-1'; process.env.SHOPMONKEY_HOUSE_CUSTOMER_ID = 'house'; });
  afterEach(() => { globalThis.fetch = originalFetch; delete process.env.SHOPMONKEY_API_KEY; delete process.env.SHOPMONKEY_HOUSE_CUSTOMER_ID; delete process.env.SHOPMONKEY_LOCATION_ID; if (originalLocationId) process.env.SHOPMONKEY_LOCATION_ID = originalLocationId; });

  const invoice = { id: 'ord-1', number: '5701', locationId: 'loc-1', status: 'Invoice', deleted: false, hasPayments: false, paid: false, totalCostCents: 36928, remainingCostCents: 36928, paidCostCents: 0, customerId: 'house', customer: { customerType: 'Fleet', companyName: 'Test Motors Inc.' } };
  const at = (url: string) => new URL(url).pathname.replace(/^.*\/v3/, '');

  /** A shop that answers by route; the charge settles the order unless `sticks`. */
  function shop(order: Record<string, unknown> = {}, opts: { payments?: unknown[]; sticks?: boolean; chargeStatus?: number; blindAfter?: boolean } = {}) {
    capturedRequests = [];
    let now: Record<string, unknown> = { ...invoice, ...order };
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input instanceof Request ? input.url : input);
      const method = init?.method ?? 'GET';
      capturedRequests.push({ url, method, headers: {}, body: init?.body ? String(init.body) : undefined });
      const path = at(url);
      if (path === '/integration/payment/manual/charge') {
        if (opts.chargeStatus) return new Response(JSON.stringify({ success: false, message: 'no' }), { status: opts.chargeStatus });
        if (!opts.sticks) now = { ...now, paid: true, hasPayments: true, remainingCostCents: 0, paidCostCents: now.totalCostCents };
        return new Response(JSON.stringify({ success: true, data: { id: 'pay-1' } }), { status: 200 });
      }
      if (opts.blindAfter && charges().length) return new Response('{}', { status: 400 });
      const data = path === '/integration/payment/search' ? opts.payments ?? [] : now;
      return new Response(JSON.stringify({ success: true, data }), { status: 200 });
    }) as typeof fetch;
  }
  const call = (args: Record<string, unknown> = {}) => payments.handlers.record_internal_payment({ orderId: 'ord-1', expectedAmountCents: 36928, ...args });
  const charges = () => capturedRequests.filter(r => at(r.url) === '/integration/payment/manual/charge');

  it("records the whole balance of the shop's own invoice as Other / Internal and reads the order back", async () => {
    shop();
    const r = await call();
    assert.deepEqual(JSON.parse(r.content[0].text), { recorded: true, verified: true, paymentId: 'pay-1', orderId: 'ord-1', number: '5701', amountCents: 36928 });
    assert.equal(charges().length, 1);
    const body = JSON.parse(charges()[0].body!);
    assert.ok(!Number.isNaN(Date.parse(body.recordedDate)));
    assert.deepEqual({ ...body, recordedDate: undefined }, { orderId: 'ord-1', amountCents: 36928, paymentType: 'Other', note: 'Internal', provider: 'Manual', recordedDate: undefined });
  });

  it('refuses everything else before any write', async () => {
    const cases: Array<[string, Record<string, unknown>, Parameters<typeof shop>[1]?, Record<string, unknown>?]> = [
      ['a customer', { customerId: 'cust-1' }],
      ['another record with the shop name', { customerId: 'cust-2', customer: { customerType: 'Fleet', companyName: 'Test Motors Inc.' } }],
      ['no customer', { customerId: null }],
      ['another location', { locationId: 'loc-2' }],
      ['an estimate', { status: 'Estimate' }],
      ['a repair order', { status: 'RepairOrder' }],
      ['deleted', { deleted: true }],
      ['another order came back', { id: 'ord-2' }],
      ['part paid', { paidCostCents: 100, remainingCostCents: 36828 }],
      ['already paid', { paid: true, remainingCostCents: 0, paidCostCents: 36928 }],
      ['balance unknown', { remainingCostCents: null }],
      ['another total', { totalCostCents: 50000, remainingCostCents: 50000 }],
      ['a payment on file', {}, { payments: [{ id: 'old' }] }],
      ['a wrong expected amount', {}, {}, { expectedAmountCents: 36900 }],
    ];
    for (const [name, order, opts, args] of cases) {
      shop(order, opts);
      const r = await call(args);
      assert.equal(r.isError, true, name);
      assert.match(r.content[0].text, /nothing was recorded/, name);
      assert.equal(charges().length, 0, name);
    }
  });

  it('refuses a missing id or an amount that is not whole cents, without a request', async () => {
    for (const args of [{ orderId: '' }, { orderId: '..' }, { orderId: 'a/b' }, { expectedAmountCents: undefined }, { expectedAmountCents: 369.28 }, { expectedAmountCents: 0 }, { expectedAmountCents: '36928' }]) {
      shop();
      assert.equal((await call(args)).isError, true);
      assert.equal(capturedRequests.length, 0);
    }
  });

  it('refuses while the shop record or the location is not set on the server', async () => {
    for (const name of ['SHOPMONKEY_HOUSE_CUSTOMER_ID', 'SHOPMONKEY_LOCATION_ID']) {
      const was = process.env[name];
      for (const value of [undefined, '', ' ']) {
        if (value === undefined) delete process.env[name]; else process.env[name] = value;
        shop({ customerId: value ?? null, ...(name === 'SHOPMONKEY_LOCATION_ID' ? { customerId: 'house', locationId: value } : {}) });
        assert.equal((await call()).isError, true, `${name}=${JSON.stringify(value)}`);
        assert.equal(charges().length, 0);
      }
      process.env[name] = was;
    }
  });

  it('after an unclear answer it warns, and refuses a second payment on that order only', async () => {
    const one = { id: 'ord-5xx' }; const args = { orderId: 'ord-5xx' };
    shop(one, { chargeStatus: 502 });
    assert.match((await call(args)).content[0].text, /may have been recorded/);
    shop(one);
    assert.match((await call(args)).content[0].text, /without a clear answer.*nothing was recorded/);
    assert.equal(charges().length, 0);
    shop();
    assert.equal(JSON.parse((await call()).content[0].text).verified, true, 'another order is not held');
  });

  it('two calls at once record one payment', async () => {
    shop();
    const both = await Promise.all([call(), call()]);
    assert.equal(both.filter(r => r.isError).length, 1);
    assert.equal(charges().length, 1);
  });

  it('says verified: false when the order does not read as paid, and frees the order after a failure', async () => {
    shop({}, { sticks: true });
    assert.equal(JSON.parse((await call()).content[0].text).verified, false);
    shop({}, { blindAfter: true });
    const blind = JSON.parse((await call()).content[0].text);
    assert.deepEqual([blind.recorded, blind.verified], [true, false], 'a failed read-back does not hide the payment');
    shop({}, { chargeStatus: 400 });
    await assert.rejects(call());
    shop();
    assert.equal(JSON.parse((await call()).content[0].text).verified, true);
  });
});
