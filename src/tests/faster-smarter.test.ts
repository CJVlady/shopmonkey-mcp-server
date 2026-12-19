// 4.11.0: compact answers, idempotent and bulk labels, the soft-delete gate, wider vehicle and order tools,
// search_vehicles and a trimmed list_users. Each test names the production change that would make it fail.
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';

import * as labels from '../tools/labels.js';
import * as vehicles from '../tools/vehicles.js';
import * as orders from '../tools/orders.js';
import * as labor from '../tools/labor.js';
import { handlers as apiTools } from '../tools/api.js';
import { findRoute, needsConfirmation, routeMayNeedConfirm } from '../catalog/index.js';
import { outcomeOf } from '../journal.js';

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
const already: Mock = { status: 400, body: { success: false, code: 'API-1168a0', message: 'This label is already assigned' } };
const textOf = (r: { content: Array<{ text?: string }> }) => r.content[0].text ?? '';

function env() {
  beforeEach(() => { process.env.SHOPMONKEY_API_KEY = 'test-key-123'; });
  afterEach(() => {
    globalThis.fetch = originalFetch;
    delete process.env.SHOPMONKEY_API_KEY;
    delete process.env.SHOPMONKEY_LOCATION_ID;
    delete process.env.SHOPMONKEY_COMPANY_ID;
  });
}

describe('compact answers', () => {
  env();
  it('tool answers are one-line JSON (fails if pretty-printing comes back)', async () => {
    mock([ok({ id: 'veh-1', make: 'Honda', model: 'CR-V' })]);
    const text = textOf(await vehicles.handlers.get_vehicle({ id: 'veh-1' }));
    assert.ok(!text.includes('\n'), text);
    assert.equal(JSON.parse(text).make, 'Honda');
  });
});

describe('assign_label', () => {
  env();
  it('a label already on the record is done, not an error (fails if API-1168a0 is thrown again)', async () => {
    mock([already]);
    const r = await labels.handlers.assign_label({ labelId: 'lab-1', entity: 'Order', entityId: 'ord-1' });
    assert.ok(!r.isError, textOf(r));
    assert.deepEqual(JSON.parse(textOf(r)), { labelId: 'lab-1', entity: 'Order', entityId: 'ord-1', assigned: true, alreadyAssigned: true });
  });

  it('another 400 still fails', async () => {
    mock([{ status: 400, body: { success: false, code: 'API-0000', message: 'Label not found' } }]);
    await assert.rejects(labels.handlers.assign_label({ labelId: 'lab-1', entity: 'Order', entityId: 'ord-1' }));
  });

  it('entityIds labels several records in one call and reports each (fails without the bulk loop)', async () => {
    mock([ok({ id: 'x' }), already, { status: 404, body: { success: false, code: 'API-404', message: 'Order not found' } }]);
    const r = await labels.handlers.assign_label({ labelId: 'lab-1', entity: 'Order', entityIds: ['o1', 'o2', 'o3'] });
    assert.equal(sent.length, 3);
    for (const [i, id] of ['o1', 'o2', 'o3'].entries()) {
      assert.equal(sent[i].method, 'PUT');
      assert.deepEqual(sent[i].body, { entity: 'Order', entityId: id });
    }
    const out = JSON.parse(textOf(r));
    assert.equal(out.assigned, 2);
    assert.equal(out.failed, 1);
    assert.equal(out.results[1].alreadyAssigned, true);
    assert.equal(out.results[2].assigned, false);
    assert.equal(r.isError, true);
  });

  it('refuses entityId and entityIds together, neither, or duplicates, before any call', async () => {
    mock([]);
    for (const args of [
      { labelId: 'l', entity: 'Order', entityId: 'a', entityIds: ['b'] },
      { labelId: 'l', entity: 'Order' },
      { labelId: 'l', entity: 'Order', entityIds: ['a', 'a'] },
    ]) assert.equal((await labels.handlers.assign_label(args)).isError, true);
    assert.equal(sent.length, 0);
  });

  it('the journal counts an already-assigned refusal as no write, not an upstream error', () => {
    const failed = { method: 'PUT', route: 'PUT /label/:id/assign', path: '/label/:id/assign', status: 400, ok: false, code: 'API-1168a0', access: 'write' as const };
    assert.equal(outcomeOf(false, [failed]), 'upstream_error');
    assert.equal(outcomeOf(false, [{ ...failed, noop: true }]), 'no_write');
    assert.equal(outcomeOf(false, [{ ...failed, noop: true }, { ...failed, ok: true, status: 200 }]), 'written');
  });
});

describe('soft-delete gate', () => {
  env();
  it('a body with deleted: true needs the owner (fails if needsConfirmation ignores the body again)', () => {
    const route = findRoute({ routeId: 'PUT /order/:id' })!;
    assert.equal(needsConfirmation(route, { id: 'o' }, { name: 'x' }), false);
    assert.equal(needsConfirmation(route, { id: 'o' }, { deleted: true }), true);
    assert.equal(needsConfirmation(route, { id: 'o' }, { deleted: false }), false);
  });

  it('execute_api_write with deleted: true sends nothing without confirm', async () => {
    mock([]);
    const r = await apiTools.execute_api_write({ routeId: 'PUT /vehicle/:id', pathParams: { id: 'veh-1' }, body: { deleted: true } });
    assert.equal(r.isError, true);
    assert.match(textOf(r), /Confirm with the owner/);
    assert.equal(sent.length, 0);
  });

  it('a named tool whose body can soft-delete takes confirm', () => {
    assert.equal(routeMayNeedConfirm(findRoute({ routeId: 'PUT /inventory_part/:id' })!), true);
    assert.equal(routeMayNeedConfirm(findRoute({ routeId: 'POST /order/:orderId/service/:serviceId/labor' })!), false);
  });
});

describe('wider order and vehicle tools', () => {
  env();
  it('update_order sends the service writer and due date and verifies the date as an instant', async () => {
    mock([ok({ id: 'ord-1', serviceWriterId: 'u-1', dueDate: '2026-12-20T17:00:00.000Z', archived: true })]);
    const r = await orders.handlers.update_order({ id: 'ord-1', serviceWriterId: 'u-1', dueDate: '2026-12-20T17:00:00Z', archived: true });
    assert.deepEqual(sent[0].body, { serviceWriterId: 'u-1', dueDate: '2026-12-20T17:00:00Z', archived: true });
    const out = JSON.parse(textOf(r));
    assert.deepEqual(out.applied.sort(), ['archived', 'dueDate', 'serviceWriterId']);
    assert.equal(out.allApplied, true);
  });

  it('create_vehicle sends unit, engine and the default location', async () => {
    process.env.SHOPMONKEY_LOCATION_ID = 'loc-1';
    mock([ok({ id: 'veh-9' })]);
    await vehicles.handlers.create_vehicle({ year: 2008, make: 'BMW', model: '528i', unit: '6301', engine: '3.0L L6 (N52B30A)', hacker: 'x' });
    assert.deepEqual(sent[0].body, { year: 2008, make: 'BMW', model: '528i', unit: '6301', engine: '3.0L L6 (N52B30A)', locationId: 'loc-1' });
  });

  it('update_vehicle reports what Shopmonkey stored and what it did not', async () => {
    mock([ok({ id: 'veh-1', unit: '6255', submodel: null })]);
    const out = JSON.parse(textOf(await vehicles.handlers.update_vehicle({ id: 'veh-1', unit: '6255', submodel: 'Touring', mileage: 100 })));
    assert.deepEqual(out.applied, ['unit']);
    assert.deepEqual(out.ignored, { submodel: { requested: 'Touring', stored: null } });
    assert.equal(out.allApplied, false);
  });

  it('update_vehicle with nothing to change sends nothing', async () => {
    mock([]);
    const r = await vehicles.handlers.update_vehicle({ id: 'veh-1' });
    assert.equal(r.isError, true);
    assert.equal(sent.length, 0);
  });
});

describe('search_vehicles', () => {
  env();
  const crv = { id: 'v1', companyId: 'c1', year: 2017, make: 'Honda', model: 'CR-V', submodel: 'Touring', vin: '5J6RW2H91HL013574', unit: '6255', computed_ymm: '2017 honda cr-v touring', currentOwnerName: 'Northwest Motors Inc.', orderCount: 4 };
  const bmw = { id: 'v2', companyId: 'c1', year: 2008, make: 'BMW', model: '528i', vin: 'WBANU53508CT00918', unit: null, computed_ymm: '2008 bmw 528i base' };

  it('a full VIN is sent as an exact value, a partial one as contains', async () => {
    mock([ok([crv], { hasMore: false, total: 1 })]);
    await vehicles.handlers.search_vehicles({ vin: '5j6rw2h91hl013574' });
    assert.deepEqual(sent[0].body?.where, { vin: '5J6RW2H91HL013574' });
    assert.ok(sent[0].url.endsWith('/vehicle/search'));
    mock([ok([crv], { hasMore: false, total: 1 })]);
    await vehicles.handlers.search_vehicles({ vin: 'HL013574' });
    assert.deepEqual(sent[0].body?.where, { vin: { contains: 'HL013574' } });
  });

  it('text matches words in any order with the longest word filtered at Shopmonkey', async () => {
    mock([ok([bmw, { ...bmw, id: 'v3', computed_ymm: '2012 bmw 528i xdrive' }], { hasMore: false, total: 2 })]);
    const out = JSON.parse(textOf(await vehicles.handlers.search_vehicles({ text: '528i BMW 2008' })));
    assert.deepEqual(sent[0].body?.where, { computed_ymm: { contains: '528i' } });
    assert.equal(out.found, 1);
    assert.equal(out.vehicles[0].id, 'v2');
  });

  it('drops rows that miss the filter and warns that Shopmonkey may not have applied it (fails without row checks)', async () => {
    mock([ok([bmw, crv], { hasMore: false, total: 2 })]);
    const out = JSON.parse(textOf(await vehicles.handlers.search_vehicles({ unit: '6255' })));
    assert.equal(out.found, 1);
    assert.equal(out.vehicles[0].unit, '6255');
    assert.equal(out.unmatchedDropped, 1);
    assert.match(out.warning, /may no longer apply it/);
  });

  it('answers compact rows and hides deleted, other-company and other-location vehicles (fails without the location check)', async () => {
    process.env.SHOPMONKEY_COMPANY_ID = 'c1';
    process.env.SHOPMONKEY_LOCATION_ID = 'loc-1';
    const here = { ...crv, locationIds: ['loc-1'] };
    mock([ok([
      here,
      { ...here, id: 'v7', locationIds: ['loc-2', 'loc-1'] },
      { ...here, id: 'v8', deleted: true },
      { ...here, id: 'v9', companyId: 'other' },
      { ...here, id: 'v10', locationIds: ['loc-2'] },
    ], { hasMore: false, total: 5 })]);
    const out = JSON.parse(textOf(await vehicles.handlers.search_vehicles({ vin: '013574' })));
    assert.equal(out.found, 2);
    assert.deepEqual(out.vehicles.map((v: { id: string }) => v.id), ['v1', 'v7']);
    assert.equal(out.deletedHidden, 1);
    assert.equal(out.foreignWithheld, 2);
    assert.deepEqual(Object.keys(out.vehicles[0]).sort(), ['engine', 'id', 'lastServicedDate', 'licensePlate', 'make', 'model', 'orderCount', 'owner', 'ownerCount', 'submodel', 'unit', 'vin', 'year']);
    assert.equal(out.vehicles[0].owner, 'Northwest Motors Inc.');
  });

  it('a plate alone is probed with a piece every stored spelling contains, then matched normalized', async () => {
    const stored = { ...crv, licensePlate: 'ab 123' };
    mock([ok([stored, { ...crv, id: 'v4', licensePlate: 'XY1234' }], { hasMore: false, total: 2 })]);
    const out = JSON.parse(textOf(await vehicles.handlers.search_vehicles({ licensePlate: 'AB-123' })));
    assert.deepEqual(sent[0].body?.where, { licensePlate: { contains: '123', mode: 'insensitive' } });
    assert.equal(out.found, 1);
    assert.equal(out.vehicles[0].licensePlate, 'ab 123');
    assert.equal(vehicles.plateProbe('ABC'), 'ABC');
    assert.equal(vehicles.plateProbe('7XYZ1234'), '234');
  });

  it('refuses an empty search or a malformed VIN before any call', async () => {
    mock([]);
    assert.equal((await vehicles.handlers.search_vehicles({})).isError, true);
    assert.equal((await vehicles.handlers.search_vehicles({ vin: 'ABC' })).isError, true);
    assert.equal((await vehicles.handlers.search_vehicles({ vin: 'OOOOOOOO' })).isError, true);
    assert.equal(sent.length, 0);
  });
});

describe('list_users', () => {
  env();
  it('active: true keeps the current team and drops sign-in meta (IP, geo, session)', async () => {
    mock([ok([
      { id: 'u1', firstName: 'CJ', active: true, meta: { ip: '1.2.3.4', geo: { lat: 1 } } },
      { id: 'u2', firstName: 'Old', active: false, meta: { ip: '5.6.7.8' } },
    ])]);
    const rows = JSON.parse(textOf(await labor.handlers.list_users({ active: true })));
    assert.deepEqual(rows, [{ id: 'u1', firstName: 'CJ', active: true }]);
  });

  it('active reads every page before it filters, so a user past the first 100 is found (fails on one page)', async () => {
    const page1 = Array.from({ length: 100 }, (_, i) => ({ id: `old-${i}`, active: false }));
    mock([ok(page1, { hasMore: true }), ok([{ id: 'u-late', active: true }], { hasMore: false })]);
    const rows = JSON.parse(textOf(await labor.handlers.list_users({ active: true })));
    assert.deepEqual(rows, [{ id: 'u-late', active: true }]);
    assert.equal(sent.length, 2);
    assert.equal(new URL(sent[1].url).searchParams.get('skip'), '100');
  });

  it('without active, rows keep their order and lose only meta', async () => {
    mock([ok([{ id: 'u1', active: true, meta: {} }, { id: 'u2', active: false }])]);
    const rows = JSON.parse(textOf(await labor.handlers.list_users({})));
    assert.deepEqual(rows, [{ id: 'u1', active: true }, { id: 'u2', active: false }]);
  });
});
