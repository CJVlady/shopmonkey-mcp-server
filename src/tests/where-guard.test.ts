// 4.12.0: fail-closed where filters, the raw part-return check, per-tool stats. Each case is from a live probe of
// 2026-12-19 or the write journal; each test names the change that would make it fail.
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';

import { whereProblems, rowMatches, filterIgnored, whereOf } from '../where-guard.js';
import { handlers as apiTools } from '../tools/api.js';
import { recordToolCall, toolStats, resetToolStats, noteFilterRefusal } from '../tool-stats.js';

const originalFetch = globalThis.fetch;
type Mock = { status?: number; body?: unknown };
let queue: Mock[] = [];
let sent: Array<{ url: string; method: string; body?: Record<string, unknown> }> = [];
function mock(responses: Mock[]) {
  queue = [...responses];
  sent = [];
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    sent.push({ url, method: init?.method ?? 'GET', body: init?.body ? JSON.parse(String(init.body)) : undefined });
    const m = queue.shift() ?? { body: { success: true, data: {} } };
    const text = JSON.stringify(m.body ?? {});
    return new Response(text, { status: m.status ?? 200, headers: { 'content-length': String(text.length) } });
  }) as typeof fetch;
}
const ok = (data: unknown, meta?: unknown): Mock => ({ body: { success: true, data, ...(meta ? { meta } : {}) } });
const textOf = (r: { content: Array<{ text?: string }> }) => r.content[0].text ?? '';

describe('whereProblems: only filters Shopmonkey applies (live probe 2026-12-19)', () => {
  it('accepts every operator that changed the vehicle count', () => {
    for (const where of [
      { make: 'Honda' }, { unit: null }, { make: { equals: 'Honda' } }, { make: { not: 'Honda' } },
      { make: { in: ['Honda'] } }, { make: { notIn: ['Honda', 'Ford'] } }, { year: { gte: 2024 } }, { year: { lt: 2000 } },
      { year: { gt: 1, lte: 2030 } }, { make: { startsWith: 'Hon' } }, { make: { endsWith: 'onda' } },
      { make: { contains: 'honda', mode: 'insensitive' } }, { OR: [{ make: 'Honda' }, { make: 'BMW' }] },
      { AND: [{ make: 'Honda' }, { year: 2017 }] }, { NOT: { make: 'Honda' } }, { make: { not: { in: ['Honda'] } } },
    ]) assert.deepEqual(whereProblems(where), [], JSON.stringify(where));
  });

  it('refuses what Shopmonkey drops and answers with every record (fails if like/regex pass again)', () => {
    assert.match(whereProblems({ make: { like: '%Hon%' } })[0], /"like" is not a filter Shopmonkey applies/);
    assert.match(whereProblems({ make: { regex: '^Hon' } })[0], /"regex"/);
    assert.match(whereProblems({ make: { contains: 'x', mode: 'loose' } })[0], /mode must be/);
    assert.match(whereProblems({ make: ['Honda'] })[0], /needs \{"in"/);
    assert.match(whereProblems({ OR: { make: 'Honda' } })[0], /takes a list/);
    assert.match(whereProblems({ customer: { firstName: 'Ann' } })[0], /"firstName" is not a filter/);
  });

  it('part return status must be {"in": [...]} (bare and equals answered 500 live)', () => {
    assert.match(whereProblems({ status: 'Ready' }, 'POST /part_return/search')[0], /answers 500/);
    assert.match(whereProblems({ status: { equals: 'Ready' } }, 'POST /part_return/search')[0], /answers 500/);
    assert.deepEqual(whereProblems({ status: { in: ['Ready'] } }, 'POST /part_return/search'), []);
    assert.deepEqual(whereProblems({ status: 'Ready' }, 'POST /vehicle/search'), []);
  });
});

describe('rowMatches and filterIgnored', () => {
  const honda = { id: 'v1', make: 'Honda', year: 2017, unit: null, updatedDate: '2026-12-10T16:18:51.672Z' };
  const acura = { id: 'v2', make: 'Acura', year: 2015, unit: '6255', updatedDate: '2026-11-01T00:00:00.000Z' };

  it('judges each operator like Shopmonkey did live', () => {
    assert.equal(rowMatches(honda, { make: 'Honda' }), true);
    assert.equal(rowMatches(acura, { make: 'Honda' }), false);
    assert.equal(rowMatches(honda, { make: { contains: 'honda', mode: 'insensitive' } }), true);
    assert.equal(rowMatches(honda, { make: { contains: 'honda' } }), false);
    assert.equal(rowMatches(honda, { year: { gte: 2017, lt: 2018 } }), true);
    assert.equal(rowMatches(acura, { OR: [{ make: 'Honda' }, { year: 2015 }] }), true);
    assert.equal(rowMatches(honda, { NOT: { make: 'Honda' } }), false);
    assert.equal(rowMatches(honda, { unit: null }), true);
    assert.equal(rowMatches(honda, { updatedDate: { gte: '2026-12-01' } }), true);
    assert.equal(rowMatches(acura, { updatedDate: { gte: '2026-12-01' } }), false);
    assert.equal(rowMatches(honda, { make: { notIn: ['Acura'] } }), true);
  });

  it('a misspelled field (mkae) is caught: no row carries it (fails without the absent-field check)', () => {
    assert.match(filterIgnored({ mkae: 'Honda' }, [honda, acura])!, /no returned record has "mkae"/);
  });

  it('rows that miss the filter are caught: Shopmonkey did not apply it', () => {
    assert.match(filterIgnored({ make: 'Honda' }, [honda, acura])!, /1 of 2 returned rows do not match/);
    assert.equal(filterIgnored({ make: 'Honda' }, [honda]), undefined);
    assert.equal(filterIgnored({ make: 'Honda' }, []), undefined);
  });

  it('reads where from the body, or from the query as JSON text or an object', () => {
    assert.deepEqual(whereOf(undefined, { where: { a: 1 } }), { a: 1 });
    assert.deepEqual(whereOf({ where: '{"a":1}' }, undefined), { a: 1 });
    assert.deepEqual(whereOf({ where: { a: 1 } }, undefined), { a: 1 });
    assert.equal(whereOf({}, {}), undefined);
  });
});

describe('get_api_data with a where', () => {
  beforeEach(() => { process.env.SHOPMONKEY_API_KEY = 'test-key-123'; resetToolStats(); });
  afterEach(() => { globalThis.fetch = originalFetch; delete process.env.SHOPMONKEY_API_KEY; });

  it('refuses an unknown operator before anything is sent', async () => {
    mock([]);
    const r = await apiTools.get_api_data({ routeId: 'POST /purchase_order/search', body: { where: { status: { like: 'Ord%' } } } });
    assert.equal(r.isError, true);
    assert.match(textOf(r), /nothing was sent/);
    assert.equal(sent.length, 0);
    assert.equal(toolStats().filterRefusals, 1);
  });

  it('withholds an answer whose rows ignore the filter (fails if every record passes as a match again)', async () => {
    mock([ok([{ id: 'p1', status: 'Ordered' }, { id: 'p2', status: 'Draft' }], { hasMore: false, total: 2 })]);
    const r = await apiTools.get_api_data({ routeId: 'POST /purchase_order/search', body: { where: { status: { in: ['Ordered'] } } } });
    assert.equal(r.isError, true);
    assert.match(textOf(r), /1 of 2 returned rows do not match/);
  });

  it('passes a filter Shopmonkey applied', async () => {
    mock([ok([{ id: 'p1', status: 'Ordered' }], { hasMore: false, total: 1 })]);
    const r = await apiTools.get_api_data({ routeId: 'POST /purchase_order/search', body: { where: { status: { in: ['Ordered'] } } } });
    assert.notEqual(r.isError, true, textOf(r));
    assert.equal(JSON.parse(textOf(r)).data.length, 1);
  });

  it('verifyFilter: false lets a filter on an unreturned field through', async () => {
    mock([ok([{ id: 'p1' }], { hasMore: false, total: 1 })]);
    const r = await apiTools.get_api_data({ routeId: 'POST /purchase_order/search', body: { where: { hiddenFlag: true } }, verifyFilter: false });
    assert.notEqual(r.isError, true, textOf(r));
  });
});

describe('raw part returns', () => {
  beforeEach(() => { process.env.SHOPMONKEY_API_KEY = 'test-key-123'; });
  afterEach(() => { globalThis.fetch = originalFetch; delete process.env.SHOPMONKEY_API_KEY; });

  it('a second return for the same part line through execute_api_write is refused (RO 5795, 2026-12-15)', async () => {
    mock([ok([{ id: 'ret-1', partId: 'part-9', returnType: 'PartReturn', status: 'Ready' }])]);
    const r = await apiTools.execute_api_write({ routeId: 'POST /part_return', body: { partReturnPartType: 'PartReturn', partId: 'part-9', quantity: 1, returnType: 'PartReturn' } });
    assert.equal(r.isError, true);
    assert.match(textOf(r), /already has return ret-1/);
    assert.equal(sent.length, 1);
    assert.ok(sent[0].url.endsWith('/part_return/search'));
    assert.deepEqual(sent[0].body?.where, { partId: { in: ['part-9'] } });
  });

  it('the first return for a line is sent', async () => {
    mock([ok([]), ok({ id: 'ret-2', partId: 'part-7' })]);
    const r = await apiTools.execute_api_write({ routeId: 'POST /part_return', body: { partReturnPartType: 'PartReturn', partId: 'part-7', quantity: 1, returnType: 'PartReturn' } });
    assert.notEqual(r.isError, true, textOf(r));
    assert.equal(sent.length, 2);
    assert.equal(sent[1].method, 'POST');
  });
});

describe('tool stats', () => {
  beforeEach(() => resetToolStats());
  it('counts calls, errors and latency per tool, busiest first', () => {
    for (const ms of [10, 20, 30, 40, 500]) recordToolCall('get_order', ms, false);
    recordToolCall('assign_label', 90, true);
    noteFilterRefusal();
    const s = toolStats();
    assert.equal(s.calls, 6);
    assert.equal(s.errors, 1);
    assert.equal(s.filterRefusals, 1);
    assert.equal(s.tools[0].tool, 'get_order');
    assert.equal(s.tools[0].p50ms, 30);
    assert.equal(s.tools[0].maxMs, 500);
    assert.equal(s.tools[1].errors, 1);
    assert.ok(s.tools[1].lastErrorAt);
  });
});
