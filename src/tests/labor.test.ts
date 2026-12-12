import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';

import * as labor from '../tools/labor.js';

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

// ─── list_labor ───────────────────────────────────────────────────────────────

describe('list_labor', () => {
  beforeEach(() => { process.env.SHOPMONKEY_API_KEY = 'test-key-123'; delete process.env.SHOPMONKEY_LOCATION_ID; });
  afterEach(() => { globalThis.fetch = originalFetch; delete process.env.SHOPMONKEY_API_KEY; if (originalLocationId) process.env.SHOPMONKEY_LOCATION_ID = originalLocationId; });

  it('reads labor embedded on the nested order > service response', async () => {
    const scope = { orderId: 'ord-1', companyId: 'shop', locationId: 'branch' };
    setupMock(mockSuccess([{ ...scope, id: 'svc-1', labors: [{ ...scope, id: 'lab-1', serviceId: 'svc-1' }] }]));
    const result = await labor.handlers.list_labor({ orderId: 'ord-1', serviceId: 'svc-1' });
    assert.equal(capturedRequests[0].method, 'GET');
    assert.ok(capturedRequests[0].url.endsWith('/order/ord-1/service'));
    assert.equal(JSON.parse(result.content[0].text)[0].id, 'lab-1');
    assert.ok(!result.isError);
  });

  it('never uses the flat /labor route (no such endpoint)', async () => {
    setupMock(mockSuccess([{ id: 'svc-1', companyId: 'shop', locationId: 'branch', orderId: 'ord-1', labors: [] }]));
    await labor.handlers.list_labor({ orderId: 'ord-1', serviceId: 'svc-1' });
    const path = new URL(capturedRequests[0].url).pathname;
    assert.equal(path.endsWith('/order/ord-1/service'), true);
  });

  it('url-encodes ids in the path', async () => {
    setupMock(mockSuccess([{ id: 'svc 1', companyId: 'shop', locationId: 'branch', orderId: 'ord/1', labors: [] }]));
    await labor.handlers.list_labor({ orderId: 'ord/1', serviceId: 'svc 1' });
    assert.ok(capturedRequests[0].url.includes('ord%2F1'));
  });

  it('distinguishes missing, conflicting and genuinely empty labor arrays', async () => {
    const scope = { companyId: 'shop', locationId: 'branch', orderId: 'ord' };
    const service = { ...scope, id: 'service' };
    const args = { orderId: 'ord', serviceId: 'service' };
    for (const value of [{}, { labors: null }, { labors: [{ ...scope, id: 'line', serviceId: 'other' }] },
        { orderId: 'other', labors: [] }]) {
      setupMock(mockSuccess([{ ...service, ...value }]));
      assert.equal((await labor.handlers.list_labor(args)).isError, true);
    }
    setupMock(mockSuccess([{ ...service, labors: [] }]));
    assert.deepEqual(JSON.parse((await labor.handlers.list_labor(args)).content[0].text), []);
  });

  it('errors without orderId', async () => {
    setupMock(mockSuccess([]));
    const result = await labor.handlers.list_labor({ serviceId: 'svc-1' });
    assert.equal(result.isError, true);
    assert.equal(capturedRequests.length, 0);
  });

  it('errors without serviceId', async () => {
    setupMock(mockSuccess([]));
    const result = await labor.handlers.list_labor({ orderId: 'ord-1' });
    assert.equal(result.isError, true);
    assert.equal(capturedRequests.length, 0);
  });
});

// ─── assign_technician ────────────────────────────────────────────────────────

describe('assign_technician', () => {
  beforeEach(() => { process.env.SHOPMONKEY_API_KEY = 'test-key-123'; });
  afterEach(() => { globalThis.fetch = originalFetch; delete process.env.SHOPMONKEY_API_KEY; });

  it('assigns nested labor and verifies the stored technician', async () => {
    setupMock([
      mockSuccess([{id:'svc-1', labors:[{id:'lab-1',technicianId:null}]}]),
      mockSuccess({}),
      mockSuccess([{id:'svc-1', labors:[{id:'lab-1',technicianId:'usr-9'}]}]),
    ]);
    const result = await labor.handlers.assign_technician({orderId:'ord-1', laborIds:['lab-1'],technicianId:'usr-9'});
    assert.equal(capturedRequests[0].method, 'GET');
    assert.ok(capturedRequests[1].url.endsWith('/order/ord-1/service/svc-1/labor/lab-1'));
    assert.equal(capturedRequests[1].method, 'PUT');
    assert.deepEqual(JSON.parse(capturedRequests[1].body!), {technicianId:'usr-9'});
    assert.equal(capturedRequests[2].method, 'GET');
    assert.ok(!result.isError);
  });
  it('does not report success when the provider ignores the technician write', async () => {
    const fixture=[{id:'svc-1',labors:[{id:'lab-1',technicianId:null}]}];
    setupMock([mockSuccess(fixture),mockSuccess({}),mockSuccess(fixture)]);
    const result=await labor.handlers.assign_technician({orderId:'ord-1',technicianId:'usr-9'});
    assert.equal(result.isError,true);
  });
  it('returns an error without writing when no labor matches', async () => {
    setupMock(mockSuccess([{id:'svc-1',labors:[{id:'lab-1'}]}]));
    const result=await labor.handlers.assign_technician({orderId:'ord-1',laborIds:[],technicianId:'usr-9'});
    assert.equal(result.isError,true);
    assert.equal(capturedRequests.length,1);
    assert.equal(capturedRequests[0].method,'GET');
  });

  it('errors without technicianId', async () => {
    setupMock(mockSuccess({}));
    const result = await labor.handlers.assign_technician({ orderId: 'ord-1', laborIds: ['lab-1'] });
    assert.equal(result.isError, true);
    assert.equal(capturedRequests.length, 0);
  });
});

// ─── list_timeclock ───────────────────────────────────────────────────────────

describe('list_timeclock', () => {
  beforeEach(() => { process.env.SHOPMONKEY_API_KEY = 'test-key-123'; delete process.env.SHOPMONKEY_LOCATION_ID; });
  afterEach(() => { globalThis.fetch = originalFetch; delete process.env.SHOPMONKEY_API_KEY; if (originalLocationId) process.env.SHOPMONKEY_LOCATION_ID = originalLocationId; });

  it('sends POST /timesheet/search', async () => {
    setupMock(mockSuccess([]));
    const result = await labor.handlers.list_timeclock({});
    assert.equal(capturedRequests[0].method, 'POST');
    assert.ok(capturedRequests[0].url.endsWith('/timesheet/search'));
    assert.ok(!result.isError);
  });

  const event = {
    id: 'e1', companyId: 'c', locationId: 'loc-from-env', technicianId: 'user-1',
    clockIn: '2026-05-02T00:00:00Z', clockOut: '2026-05-02T01:00:00Z', inProgress: false,
  };
  const firstPage = { where: {}, orderBy: { number: 'asc' }, limit: 100, skip: 0 };

  it('maps userId to technicianId.in and rechecks the result', async () => {
    setupMock([mockSuccess([{ ...event, id: 'e2', technicianId: 'other' }, event]), mockSuccess([])]);
    const result = await labor.handlers.list_timeclock({ userId: 'user-1' });
    assert.deepEqual(JSON.parse(capturedRequests[0].body!), { ...firstPage, where: { technicianId: { in: ['user-1'] } } });
    assert.deepEqual(JSON.parse(result.content[0].text), [event]);
  });

  it('keeps overlapping events without relying on unsupported clockIn filters', async () => {
    const overnight = { ...event, clockIn: '2026-04-30T23:00:00Z', clockOut: '2026-05-01T01:00:00Z' };
    setupMock([mockSuccess([overnight, { ...event, id: 'e2' }]), mockSuccess([])]);
    const result = await labor.handlers.list_timeclock({ startDate: '2026-05-01T00:00:00Z', endDate: '2026-05-02T00:00:00Z' });
    assert.deepEqual(JSON.parse(capturedRequests[0].body!), firstPage);
    assert.deepEqual(JSON.parse(result.content[0].text), [overnight]);
  });

  it('passes limit and skip for an unfiltered page', async () => {
    setupMock(mockSuccess([event]));
    const result = await labor.handlers.list_timeclock({ limit: 50, skip: 7 });
    assert.deepEqual(JSON.parse(capturedRequests[0].body!), { ...firstPage, limit: 50, skip: 7 });
    assert.deepEqual(JSON.parse(result.content[0].text), [event]);
  });

  it('uses locationIds for the default location and verifies each returned event', async () => {
    process.env.SHOPMONKEY_LOCATION_ID = 'loc-from-env';
    setupMock(mockSuccess([{ ...event, id: 'e2', locationId: 'other' }, event]));
    await assert.rejects(labor.handlers.list_timeclock({}), /unexpected branch/);
    setupMock(mockSuccess([event]));
    const result = await labor.handlers.list_timeclock({ skip: 15, limit: 10 });
    assert.equal(capturedRequests.length, 1);
    assert.deepEqual(JSON.parse(capturedRequests[0].body!), { ...firstPage, skip: 15, limit: 10, locationIds: ['loc-from-env'] });
    assert.deepEqual(JSON.parse(result.content[0].text), [event]);
  });
});

// ─── list_users ───────────────────────────────────────────────────────────────

describe('list_users', () => {
  beforeEach(() => { process.env.SHOPMONKEY_API_KEY = 'test-key-123'; delete process.env.SHOPMONKEY_LOCATION_ID; });
  afterEach(() => { globalThis.fetch = originalFetch; delete process.env.SHOPMONKEY_API_KEY; if (originalLocationId) process.env.SHOPMONKEY_LOCATION_ID = originalLocationId; });

  it('sends GET /user', async () => {
    setupMock(mockSuccess([]));
    const result = await labor.handlers.list_users({});
    assert.equal(capturedRequests[0].method, 'GET');
    assert.ok(capturedRequests[0].url.includes('/user'));
    assert.ok(!result.isError);
  });

  it('passes limit and skip for pagination', async () => {
    setupMock(mockSuccess([]));
    await labor.handlers.list_users({ limit: 25, skip: 0 });
    assert.ok(capturedRequests[0].url.includes('limit=25'));
  });

  it('injects SHOPMONKEY_LOCATION_ID env var when no locationId arg is provided', async () => {
    process.env.SHOPMONKEY_LOCATION_ID = 'loc-from-env';
    setupMock(mockSuccess([]));
    await labor.handlers.list_users({});
    assert.ok(capturedRequests[0].url.includes('locationId=loc-from-env'));
  });

  it('does not override an explicit locationId with the env var', async () => {
    process.env.SHOPMONKEY_LOCATION_ID = 'loc-from-env';
    setupMock(mockSuccess([]));
    await labor.handlers.list_users({ locationId: 'loc-explicit' });
    assert.ok(capturedRequests[0].url.includes('locationId=loc-explicit'));
    assert.ok(!capturedRequests[0].url.includes('loc-from-env'));
  });
});

// ─── get_user ─────────────────────────────────────────────────────────────────

describe('get_user', () => {
  beforeEach(() => { process.env.SHOPMONKEY_API_KEY = 'test-key-123'; });
  afterEach(() => { globalThis.fetch = originalFetch; delete process.env.SHOPMONKEY_API_KEY; });

  it('sends GET /user/:id', async () => {
    setupMock(mockSuccess({ id: 'user-1', name: 'Mike the Tech' }));
    const result = await labor.handlers.get_user({ id: 'user-1' });
    assert.equal(capturedRequests[0].method, 'GET');
    assert.ok(capturedRequests[0].url.endsWith('/user/user-1'));
    assert.ok(!result.isError);
  });

  it('returns the user data as JSON text', async () => {
    setupMock(mockSuccess({ id: 'user-1', name: 'Mike the Tech', role: 'Technician' }));
    const result = await labor.handlers.get_user({ id: 'user-1' });
    const parsed = JSON.parse(result.content[0].text);
    assert.equal(parsed.name, 'Mike the Tech');
    assert.equal(parsed.role, 'Technician');
  });

  it('returns an error when id is missing', async () => {
    const result = await labor.handlers.get_user({});
    assert.ok(result.isError);
    assert.ok(result.content[0].text.includes('id is required'));
  });

  it('URL-encodes special characters in the id', async () => {
    setupMock(mockSuccess({ id: 'user/1' }));
    await labor.handlers.get_user({ id: 'user/1' });
    assert.ok(capturedRequests[0].url.includes('user%2F1'));
  });
});
