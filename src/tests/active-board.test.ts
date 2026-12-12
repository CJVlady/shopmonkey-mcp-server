import { it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { handlers } from '../tools/reports.js';
import { activeBoard } from '../tools/active-board.js';

const original = globalThis.fetch;
const old = process.env.SHOPMONKEY_API_KEY;
const oldLocation = process.env.SHOPMONKEY_LOCATION_ID;
const scope = { locationId: 'branch' };
const first = { ...scope, id: 'a', companyId: 'shop', archived: false, deleted: false, number: 12,
  updatedDate: '2025-01-01T12:23:45Z', workflowStatusId: 'stage', status: 'Estimate', authorized: false };
const invoice = { ...first, id: 'b', number: 45, status: 'Invoice', internalNote: 'private' };
const report = async (args: Record<string, unknown> = scope) =>
  JSON.parse((await handlers.report_open_estimates(args)).content[0].text);
beforeEach(() => {
  process.env.SHOPMONKEY_API_KEY = 'test';
  process.env.SHOPMONKEY_LOCATION_ID = 'branch';
});
afterEach(() => {
  globalThis.fetch = original;
  if (old === undefined) delete process.env.SHOPMONKEY_API_KEY;
  else process.env.SHOPMONKEY_API_KEY = old;
  if (oldLocation === undefined) delete process.env.SHOPMONKEY_LOCATION_ID;
  else process.env.SHOPMONKEY_LOCATION_ID = oldLocation;
});

it('reuses a scoped scan across all active types and keeps the estimate cohort separate', async () => {
  const data = [first, invoice, { ...first, id: 'c', authorized: true },
    { ...first, id: 'd', status: 'RepairOrder', workflowStatusId: null },
    { ...first, id: 'e', archived: true }, { ...first, id: 'f', deleted: true },
    { ...first, id: 'g', locationId: 'foreign' }];
  let calls = 0;
  globalThis.fetch = async input => {
    const params = new URL(String(input)).searchParams;
    assert.equal(params.get('locationId'), 'branch');
    assert.equal(params.has('status'), false);
    const skip = Number(params.get('skip'));
    assert.equal(skip, calls++ * 4);
    return Response.json({ success: true, data: data.slice(skip, skip + 4),
      meta: { total: data.length, hasMore: skip === 0 } });
  };
  const result = await report();
  assert.equal(calls, 2);
  assert.equal(result.scannedOrders, 7);
  assert.deepEqual(result.orders.map((r: typeof first) => r.id), ['a']);
  assert.equal(result.count, 1);
  const b = result.activeBoard;
  assert.equal(b.observed, 4);
  assert.equal(b.unmapped, 1);
  assert.deepEqual(b.byType, { Estimate: 2, Invoice: 1, RepairOrder: 1 });
  assert.deepEqual(b.byStage, { stage: 3 });
  assert.deepEqual(b.rows[1], ['b', '45', 'Invoice', 'stage', first.updatedDate]);
  assert.ok(!JSON.stringify(result).includes('private'));
  assert.match(b.orderRevisionSha256, /^[a-f0-9]{64}$/);
});
it('keeps unscoped reports free of the supplemental roster even with a default location', async () => {
  globalThis.fetch = async () => Response.json({ success: true, data: [first, invoice], meta: { total: 2, hasMore: false } });
  const result = await report({});
  assert.equal('activeBoard' in result, false);
  assert.equal(result.count, 1);
});
it('hashes canonical scope, identities, stages and revisions, never a truncated membership', () => {
  const hash = (rows: typeof first[], partial = false) => activeBoard(rows, 'branch', 100, partial).orderRevisionSha256;
  const expected = hash([invoice, first]);
  assert.equal(hash([first, invoice]), expected);
  for (const change of [{ id: 'd' }, { workflowStatusId: 'changed' }, { updatedDate: '2025-01-01T12:24:00Z' }]) {
    assert.notEqual(hash([first, { ...invoice, ...change }]), expected);
  }
  assert.equal(hash([invoice], true), null);
  assert.throws(() => hash([first, first]));
  assert.throws(() => hash([{ ...first, locationId: 'other' }]));
  assert.throws(() => hash([{ ...first, updatedDate: 'invalid' }]));
  assert.throws(() => hash([{ ...first, archived: true }]));
});
