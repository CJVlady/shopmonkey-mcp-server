import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { definitions, handlers } from '../tools/services.js';

const originalFetch = globalThis.fetch;
const originalKey = process.env.SHOPMONKEY_API_KEY;
const originalLocation = process.env.SHOPMONKEY_LOCATION_ID;
const scope = { orderId: 'work-1', locationId: 'branch-1', companyId: 'shop-1' };
const service = (id: string, ordinal: number) => ({
  ...scope, id, ordinal, limitedView: false, parts: [], fees: [], subcontracts: [], tires: [],
  labors: [{ ...scope, serviceId: id, id: 'labor-' + id, hours: 0 }],
});
const rows = [service('z', 2), service('b', 1), service('a', 1)];
let payload: unknown;
let requests: URL[];

const list = (args: Record<string, unknown> = {}) => handlers.list_services({ orderId: scope.orderId, ...args });
async function read(args: Record<string, unknown> = {}) {
  const result = await list(args);
  assert.ok(!result.isError, result.content[0].text);
  return JSON.parse(result.content[0].text) as (typeof rows);
}

describe('order service windows', () => {
  beforeEach(() => {
    process.env.SHOPMONKEY_API_KEY = 'test';
    process.env.SHOPMONKEY_LOCATION_ID = scope.locationId;
    requests = [];
    payload = { success: true, data: rows };
    globalThis.fetch = async (input, init) => {
      assert.equal(init?.method, 'GET');
      requests.push(new URL(input instanceof Request ? input.url : String(input)));
      return Response.json(payload);
    };
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    if (originalKey === undefined) delete process.env.SHOPMONKEY_API_KEY;
    else process.env.SHOPMONKEY_API_KEY = originalKey;
    if (originalLocation === undefined) delete process.env.SHOPMONKEY_LOCATION_ID;
    else process.env.SHOPMONKEY_LOCATION_ID = originalLocation;
  });

  it('uses the unpaged endpoint and slices deterministically even after a reorder', async () => {
    const first = await read({ limit: 2, skip: 0 });
    payload = { success: true, data: [...rows].reverse() };
    const next = await read({ limit: 2, skip: 2 });
    const end = await read({ limit: 2, skip: 3 });
    assert.deepEqual(first, [rows[2], rows[1]]);
    assert.deepEqual(next, [rows[0]]);
    assert.deepEqual(end, []);
    assert.equal(requests.length, 3);
    for (const url of requests) {
      assert.ok(url.pathname.endsWith('/order/work-1/service'));
      assert.equal(url.search, '');
    }
  });

  it('honors the documented tool default and preserves embedded labor', async () => {
    payload = { success: true, data: Array.from({ length: 27 }, (_, i) => service('s' + i, i)) };
    const first = await read();
    assert.equal(first.length, 25);
    assert.equal(first[0].labors[0].hours, 0);
    assert.equal((await read({ skip: 25 })).length, 2);
  });

  it('accepts a successful empty array and consistent metadata', async () => {
    payload = { success: true, data: [], meta: { total: 0, hasMore: false } };
    assert.deepEqual(await read(), []);
    payload = { success: true, data: rows, meta: { total: 3, hasMore: false, skip: 0 } };
    assert.deepEqual(await read({ skip: 1, limit: 1 }), [rows[1]]);
  });

  it('uses the service id for ties and missing ordinal values', async () => {
    payload = { success: true, data: rows.map(s => ({ ...s, ordinal: undefined })) };
    assert.deepEqual((await read()).map(s => s.id), ['a', 'b', 'z']);
  });

  it('rejects bad arguments before a network call', async () => {
    for (const args of [{ orderId: 1 }, { orderId: ' ' }, { orderId: '..' }, { skip: -1 },
      { skip: 1.1 }, { skip: '0' }, { limit: null }, { limit: 0 }, { limit: Number.MAX_SAFE_INTEGER + 1 },
      { skip: Number.MAX_SAFE_INTEGER, limit: 1 }]) {
      assert.equal((await list(args)).isError, true);
    }
    assert.equal(requests.length, 0);
  });

  it('rejects unsupported service filters instead of silently ignoring them', async () => {
    assert.equal(definitions.find(tool => tool.name === 'list_services')?.inputSchema.additionalProperties, false);
    for (const args of [{ locationId: 'other' }, { serviceId: 'other' }, { offset: 10 }]) {
      assert.equal((await list(args)).isError, true);
    }
    assert.equal(requests.length, 0);
  });

  it('never converts partial metadata to an empty terminal page', async () => {
    for (const meta of [{ total: 4 }, { total: '3' }, { total: 2 }, { hasMore: true }, { hasMore: 'false' },
      { skip: 1 }, { offset: 1 }, { failed: true }, { timedOut: true }, { rateLimited: true }, { httpStatus: 206 }, { truncated: true }, { partial: true }, { limit: 3 },
      { total: 3, hasMore: true }, { error: 'timeout' }, { nextCursor: 'more' }, { limit: 1 }, null, []]) {
      payload = { success: true, data: rows, meta };
      assert.equal((await list({ skip: 10 })).isError, true, JSON.stringify(meta));
    }
  });

  it('checks all service identities before exposing even an earlier slice', async () => {
    for (const change of [{ id: 'z' }, { id: '  ' }, { orderId: 'wrong' }, { companyId: 'other' },
      { locationId: 'other' }, { limitedView: true }, { deleted: true }, { ordinal: 'wrong' }]) {
      payload = { success: true, data: [...rows, { ...service('end', 9), ...change }] };
      assert.equal((await list({ limit: 1 })).isError, true, JSON.stringify(change));
    }
  });

  it('rejects a wholly foreign branch and mixed shops without a default location', async () => {
    payload = { success: true, data: [{ ...rows[0], locationId: 'other', labors: [] }] };
    assert.equal((await list()).isError, true);
    delete process.env.SHOPMONKEY_LOCATION_ID;
    payload = { success: true, data: [rows[0], { ...rows[1], companyId: 'other', labors: [] }] };
    assert.equal((await list()).isError, true);
  });

  it('rejects invalid embedded collections, mismatched links and duplicate native line IDs', async () => {
    const [a, b] = rows;
    for (const change of [{ serviceId: 'foreign' }, { orderId: 'foreign' }, { id: a.labors[0].id },
      { locationId: 'foreign' }, { companyId: 'foreign' }, { id: '' }]) {
      payload = { success: true, data: [a, { ...b, labors: [{ ...b.labors[0], ...change }] }] };
      assert.equal((await list()).isError, true, JSON.stringify(change));
    }
    payload = { success: true, data: [{ ...a, labors: null }] };
    assert.equal((await list()).isError, true);
    payload = { success: true, data: {} };
    assert.equal((await list()).isError, true);
  });
});
