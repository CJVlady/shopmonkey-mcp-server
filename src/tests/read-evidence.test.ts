import { afterEach, beforeEach, it } from 'node:test';
import assert from 'node:assert/strict';
import { handlers } from '../tools/orders.js';
import { pageTotal } from '../tools/read-page.js';

const previous = globalThis.fetch;
const key = process.env.SHOPMONKEY_API_KEY;
const location = process.env.SHOPMONKEY_LOCATION_ID;
const sample = { id: 'a', companyId: 's', locationId: 'l', status: 'Estimate' };
beforeEach(() => {
  process.env.SHOPMONKEY_API_KEY = 'test';
  delete process.env.SHOPMONKEY_LOCATION_ID;
});
afterEach(() => {
  globalThis.fetch = previous;
  if (key === undefined) delete process.env.SHOPMONKEY_API_KEY;
  else process.env.SHOPMONKEY_API_KEY = key;
  if (location !== undefined) process.env.SHOPMONKEY_LOCATION_ID = location;
});

it('rejects partial success flags and ambiguous HTTP responses', async () => {
  for (const flags of [{ limitedView: true }, { statusCode: 206 }, { ok: false },
      { hasMore: true }, { nextCursor: 'missing' }, { total: 3, meta: { total: 0 } }]) {
    globalThis.fetch = async () => Response.json({ success: true, data: [], ...flags });
    await assert.rejects(handlers.list_orders({ status: 'Estimate' }), /incomplete/);
  }
  globalThis.fetch = async () => new Response(null, { status: 204 });
  await assert.rejects(handlers.list_orders({}), /empty HTTP/);
});
it('merges root and nested pagination and stops at a proven count', async () => {
  let calls = 0;
  globalThis.fetch = async () => {
    ++calls;
    return Response.json({ success: true, data: [sample], totalCount: 1, meta: { hasMore: false } });
  };
  const res = await handlers.list_orders({ status: 'Estimate' });
  assert.equal(calls, 1);
  assert.deepEqual(JSON.parse(res.content[0].text), [sample]);
});
it('preserves the previous total across a contradictory final page', () => {
  assert.throws(() => pageTotal({ hasMore: false }, 1, 1, 1), /exceed/);
  assert.throws(() => pageTotal({ total: 0, hasMore: false }, 0, 1), /exceed/);
  assert.equal(pageTotal({ total: 1, hasMore: false }, 10, 0), 1);
});
