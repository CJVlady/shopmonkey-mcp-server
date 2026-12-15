import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';

import * as labels from '../tools/labels.js';

const originalFetch = globalThis.fetch;

let capturedRequests: Array<{ url: string; method: string; body?: string }> = [];

function setupMock(data: unknown) {
  capturedRequests = [];
  const body = { success: true, data };
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    capturedRequests.push({ url, method: init?.method ?? 'GET', body: init?.body ? String(init.body) : undefined });
    return new Response(JSON.stringify(body), {
      status: 200,
      headers: { 'content-length': String(JSON.stringify(body).length) },
    });
  }) as typeof fetch;
}

describe('list_labels', () => {
  beforeEach(() => { process.env.SHOPMONKEY_API_KEY = 'test-key-123'; });
  afterEach(() => { globalThis.fetch = originalFetch; delete process.env.SHOPMONKEY_API_KEY; });

  it('sends GET /label', async () => {
    setupMock([]);
    const result = await labels.handlers.list_labels({});
    assert.equal(capturedRequests[0].method, 'GET');
    assert.ok(new URL(capturedRequests[0].url).pathname.endsWith('/label'));
    assert.ok(!result.isError);
  });

  it('sends no where filter when no filters are given', async () => {
    setupMock([]);
    await labels.handlers.list_labels({ limit: 10 });
    assert.equal(new URL(capturedRequests[0].url).searchParams.get('where'), null);
  });

  it('encodes name and entity filters into the where param', async () => {
    setupMock([]);
    await labels.handlers.list_labels({ name: 'Fleet', entity: 'Order' });
    const where = new URL(capturedRequests[0].url).searchParams.get('where');
    assert.deepEqual(JSON.parse(where!), { name: 'Fleet', entity: 'Order' });
  });

  it('passes limit and skip', async () => {
    setupMock([]);
    await labels.handlers.list_labels({ limit: 10, skip: 20 });
    const params = new URL(capturedRequests[0].url).searchParams;
    assert.equal(params.get('limit'), '10');
    assert.equal(params.get('skip'), '20');
  });
});

describe('get_label', () => {
  beforeEach(() => { process.env.SHOPMONKEY_API_KEY = 'test-key-123'; });
  afterEach(() => { globalThis.fetch = originalFetch; delete process.env.SHOPMONKEY_API_KEY; });

  it('sends GET /label/:id', async () => {
    setupMock({ id: 'lbl-1' });
    await labels.handlers.get_label({ id: 'lbl-1' });
    assert.ok(capturedRequests[0].url.includes('/label/lbl-1'));
  });

  it('url-encodes the id', async () => {
    setupMock({});
    await labels.handlers.get_label({ id: 'a/b' });
    assert.ok(capturedRequests[0].url.includes('a%2Fb'));
  });

  it('errors without an id', async () => {
    setupMock({});
    const result = await labels.handlers.get_label({});
    assert.equal(result.isError, true);
    assert.equal(capturedRequests.length, 0);
  });
});

describe('remove_ai_label', () => {
  beforeEach(() => { process.env.SHOPMONKEY_API_KEY = 'test-key-123'; });
  afterEach(() => { globalThis.fetch = originalFetch; delete process.env.SHOPMONKEY_API_KEY; });

  function shop(name: string, onOrder: boolean, sticks = false) {
    capturedRequests = [];
    let labelsNow = onOrder ? [{ id: 'lbl-1' }, { id: 'lbl-2' }] : [{ id: 'lbl-2' }];
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input instanceof Request ? input.url : input);
      const method = init?.method ?? 'GET';
      capturedRequests.push({ url, method, body: init?.body ? String(init.body) : undefined });
      if (method === 'DELETE' && !sticks) labelsNow = labelsNow.filter(l => l.id !== 'lbl-1');
      const data = method === 'DELETE' ? null : url.includes('/label/') ? { id: 'lbl-1', name } : { id: 'ord-9', labels: labelsNow };
      return new Response(JSON.stringify({ success: true, data }), { status: 200 });
    }) as typeof fetch;
  }
  const call = () => labels.handlers.remove_ai_label({ labelId: 'lbl-1', orderId: 'ord-9' });
  const text = (r: { content: Array<{ text?: string }> }) => JSON.parse(r.content[0].text!);

  it('takes off a 🤖, AI: or WAIT: label and reads the order back', async () => {
    for (const name of ['🤖 Key', 'AI: needs human', 'WAIT: Parts']) {
      shop(name, true);
      assert.deepEqual(text(await call() as never), { removed: true, verified: true, label: name, orderId: 'ord-9' });
      const del = capturedRequests.filter(r => r.method !== 'GET');
      assert.equal(del.length, 1);
      assert.ok(del[0].url.includes('/label/lbl-1/assign'));
      assert.deepEqual(JSON.parse(del[0].body!), { entity: 'Order', entityId: 'ord-9' });
    }
  });

  it("refuses a person's label and TYPE labels, and sends no write", async () => {
    for (const name of ['IN BODYSHOP', 'Need KEY', 'TYPE: Recon', 'waiting 🤖', 'AIR BAG', 'WAITING']) {
      shop(name, true);
      assert.equal((await call()).isError, true, name);
      assert.ok(capturedRequests.every(r => r.method === 'GET'), name);
    }
  });

  it('writes nothing when the order does not carry the label', async () => {
    shop('🤖 Key', false);
    assert.equal(text(await call() as never).removed, false);
    assert.ok(capturedRequests.every(r => r.method === 'GET'));
  });

  it('says verified: false when the label is still there', async () => {
    shop('🤖 Key', true, true);
    assert.equal(text(await call() as never).verified, false);
  });
});

describe('assign_label', () => {
  beforeEach(() => { process.env.SHOPMONKEY_API_KEY = 'test-key-123'; });
  afterEach(() => { globalThis.fetch = originalFetch; delete process.env.SHOPMONKEY_API_KEY; });

  it('sends PUT /label/:id/assign with entity and entityId', async () => {
    setupMock({ id: 'lbl-1' });
    const result = await labels.handlers.assign_label({ labelId: 'lbl-1', entity: 'Order', entityId: 'ord-9' });
    assert.equal(capturedRequests[0].method, 'PUT');
    assert.ok(capturedRequests[0].url.includes('/label/lbl-1/assign'));
    assert.deepEqual(JSON.parse(capturedRequests[0].body!), { entity: 'Order', entityId: 'ord-9' });
    assert.ok(!result.isError);
  });

  it('errors when any required argument is missing', async () => {
    setupMock({});
    for (const args of [
      { entity: 'Order', entityId: 'ord-9' },
      { labelId: 'lbl-1', entityId: 'ord-9' },
      { labelId: 'lbl-1', entity: 'Order' },
    ]) {
      const result = await labels.handlers.assign_label(args);
      assert.equal(result.isError, true);
    }
    assert.equal(capturedRequests.length, 0);
  });
});
