import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { handlers } from '../tools/labor.js';

const originalFetch = globalThis.fetch;
const originalKey = process.env.SHOPMONKEY_API_KEY;
const originalLocation = process.env.SHOPMONKEY_LOCATION_ID;
const args = { startDate: '2026-05-01T00:00:00-05:00', endDate: '2026-05-02T00:00:00-05:00' };
const event = {
  id: 'A', companyId: 'C', locationId: 'L', technicianId: 'T',
  clockIn: '2026-05-01T07:00:00Z', clockOut: '2026-05-01T08:00:00Z', inProgress: false,
};
type Page = { data: unknown; meta?: Record<string, unknown>; success?: boolean };
function mock(...pages: Page[]) {
  const requests: Array<Record<string, unknown>> = [];
  globalThis.fetch = async (url, init) => {
    assert.equal(init?.method, 'POST');
    assert.ok(String(url).endsWith('/timesheet/search'));
    requests.push(JSON.parse(String(init.body)));
    return Response.json({ success: true, ...(pages.shift() ?? { data: [] }) });
  };
  return requests;
}

async function read(params: Record<string, unknown> = args) {
  return JSON.parse((await handlers.list_timeclock(params)).content[0].text);
}

describe('list_timeclock window and completeness', () => {
  beforeEach(() => {
    process.env.SHOPMONKEY_API_KEY = 'test';
    delete process.env.SHOPMONKEY_LOCATION_ID;
    mock();
  });
  afterEach(() => {
    globalThis.fetch = originalFetch;
    if (originalKey === undefined) delete process.env.SHOPMONKEY_API_KEY;
    else process.env.SHOPMONKEY_API_KEY = originalKey;
    if (originalLocation === undefined) delete process.env.SHOPMONKEY_LOCATION_ID;
    else process.env.SHOPMONKEY_LOCATION_ID = originalLocation;
  });

  it('walks short and unsorted pages, ignores stale rows and slices only after filtering', async () => {
    const stale = { ...event, id: 'X', clockIn: '2024-01-01T12:00:00Z', clockOut: '2024-01-01T13:00:00Z' };
    const second = { ...event, id: 'B' };
    const requests = mock({ data: [stale] }, { data: [second, event] }, { data: [] });
    assert.deepEqual(await read({ ...args, limit: 1, skip: 1 }), [second]);
    assert.deepEqual(requests.map(r => r.skip), [0, 1, 3]);
  });

  it('excludes both touching edges and keeps overnight overlaps', async () => {
    const left = { ...event, id: 'L', clockIn: '2026-05-01T02:00:00Z', clockOut: args.startDate };
    const right = { ...event, id: 'R', clockIn: args.endDate, clockOut: '2026-05-02T07:00:00Z' };
    const overnight = { ...left, id: 'N', clockOut: '2026-05-01T05:00:00.001Z' };
    mock({ data: [left, right, overnight] });
    assert.deepEqual(await read(), [overnight]);
  });

  it('includes the full UTC end date and excludes midnight of the next day', async () => {
    const before = { ...event, clockIn: '2026-05-01T23:59:59.999Z', clockOut: '2026-05-02T01:00:00Z' };
    mock({ data: [before, { ...before, id: 'B', clockIn: '2026-05-02T00:00:00Z' }] });
    assert.deepEqual(await read({ startDate: '2026-05-01', endDate: '2026-05-01' }), [before]);
  });

  it('uses real instants across a DST rollback', async () => {
    const fallback = { ...event, clockIn: '2025-11-02T01:59:00-05:00', clockOut: '2025-11-02T01:01:00-06:00' };
    mock({ data: [fallback] });
    assert.deepEqual(await read({ startDate: '2025-11-02T06:59:30Z', endDate: '2025-11-02T07:00:30Z' }), [fallback]);
  });

  it('keeps an open timer provisional, without manufacturing a clock-out', async () => {
    const open = { ...event, clockOut: null, inProgress: true };
    mock({ data: [open] });
    assert.deepEqual(await read(), [open]);
  });

  it('validates every returned event on filtered and unfiltered reads', async () => {
    for (const params of [args, {}]) {
      for (const extra of [{ clockIn: 'invalid' }, { clockOut: event.clockIn }, { clockOut: null }, { inProgress: true },
        { id: '' }, { companyId: null }, { locationId: '' }, { technicianId: null }, { deleted: true },
        { deletedDate: event.clockOut }, { limitedView: true }, { limitedView: 'false' }]) {
        mock({ data: [event, { ...event, id: 'B', ...extra }] });
        await assert.rejects(read(params), /incomplete/);
      }
    }
  });

  it('keeps native page order and an open timer on a valid unfiltered read', async () => {
    const open = { ...event, id: 'B', limitedView: false, clockOut: null, inProgress: true };
    const requests = mock({ data: [open, event] });
    assert.deepEqual(await read({ skip: 3, limit: 2 }), [open, event]);
    assert.deepEqual(requests.map(r => [r.skip, r.limit]), [[3, 2]]);
  });

  it('cannot silently ignore unsupported filters', async () => {
    const requests = mock();
    await assert.rejects(read({ technicianId: 'T' }), /unsupported time filter/);
    assert.equal(requests.length, 0);
  });

  it('rejects invalid dates, naive timestamps, empty intervals and malformed options before reading', async () => {
    const requests = mock();
    for (const extra of [{ startDate: '2026-02-29' }, { startDate: '2026-01-01T00:00:00' },
      { startDate: '2025-12-11T04:30:00-00:00' }, { startDate: args.endDate },
      { endDate: '2026-04-28' }, { limit: 0 }, { skip: -1 }, { limit: 1.5 }, { userId: '' }, { locationId: false }]) {
      await assert.rejects(read({ ...args, ...extra }), /incomplete/);
    }
    assert.equal(requests.length, 0);
  });

  it('does not disclose another company even if a provider returns mixed tenants', async () => {
    mock({ data: [event, { ...event, id: 'B', companyId: 'Z' }] });
    await assert.rejects(read(), /mixed companies/);
  });

  it('rejects replayed pages instead of returning a filtered prefix', async () => {
    mock({ data: [event] }, { data: [{ ...event, clockOut: '2026-05-01T09:00:00Z' }] });
    await assert.rejects(read(), /repeated/);
  });

  it('fails on upstream errors and malformed pages after a matching row', async () => {
    for (const page of [{ data: [], success: false }, { data: {} }, { data: [], meta: { partial: true } }]) {
      mock({ data: [event] }, page);
      await assert.rejects(read());
    }
  });

  it('rejects contradictory counts, offsets and outstanding pages', async () => {
    for (const meta of [{ total: 2 }, { hasMore: true }, { total: 0 }, { total: 2, hasMore: false },
      { skip: 1 }, { total: -1 }, { hasMore: 'false' }, { errors: ['failure'] }, { incomplete: true }]) {
      mock({ data: [event], meta });
      await assert.rejects(read(), /incomplete/);
    }
  });

  it('accepts a verified final count after a provider-capped page', async () => {
    for (const count of ['total', 'totalCount']) {
      const requests = mock({ data: [event], meta: { hasMore: true, [count]: 2 } },
        { data: [{ ...event, id: 'B' }], meta: { hasMore: false, [count]: 2 } });
      assert.equal((await read()).length, 2);
      assert.equal(requests.length, 2);
    }
  });

  it('refuses oversized scans before claiming an empty day', async () => {
    mock({ data: [event], meta: { total: 5001 } });
    await assert.rejects(read(), /record limit/);
  });

  it('flags dates outside either edge of the available clock history', async () => {
    for (const params of [{ startDate: '2026-12-01', endDate: '2026-12-01' },
      { startDate: '2025-04-01', endDate: '2025-04-01' },
      { startDate: event.clockOut }, { endDate: event.clockIn }]) {
      mock({ data: [event] }, { data: [] });
      await assert.rejects(read(params), /coverage unverified/);
    }
  });

  it('requires relevant events to assess even a one-sided date filter', async () => {
    for (const params of [args, { startDate: args.startDate }, { endDate: args.endDate }]) {
      mock({ data: [] });
      await assert.rejects(read(params), /coverage unverified/);
    }
    mock({ data: [event] });
    await assert.rejects(read({ ...args, userId: 'other' }), /coverage unverified/);
    mock({ data: [] });
    assert.deepEqual(await read({ userId: 'other' }), []);
  });

  it('allows a gap bounded by two events that touch the requested edges', async () => {
    const left = { ...event, id: 'L', clockIn: '2026-05-01T02:00:00Z', clockOut: args.startDate };
    const right = { ...event, id: 'R', clockIn: args.endDate, clockOut: '2026-05-02T07:00:00Z' };
    mock({ data: [right] }, { data: [left] });
    assert.deepEqual(await read(), []);
  });

  it('keeps valid empty pages after matching results and rejects deleted clocks', async () => {
    mock({ data: [event] });
    assert.deepEqual(await read({ ...args, skip: 1 }), []);
    mock({ data: [{ ...event, deleted: true }] });
    await assert.rejects(read(), /deleted event/);
  });
});
