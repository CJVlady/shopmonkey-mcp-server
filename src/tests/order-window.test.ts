import { it, afterEach, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { handlers } from '../tools/orders.js';
import { orderWindow } from '../tools/order-window.js';
import { handlers as reports } from '../tools/reports.js';

const real = globalThis.fetch;
const oldKey = process.env.SHOPMONKEY_API_KEY;
const oldLocation = process.env.SHOPMONKEY_LOCATION_ID;
const row = (id: string, status = 'Estimate', archived = false) =>
  ({ id, status, companyId: 'tenant', locationId: 'site', archived, deleted: false, authorized: false });
const calls: number[] = [];

beforeEach(() => {
  calls.length = 0;
  process.env.SHOPMONKEY_API_KEY = 'test';
  process.env.SHOPMONKEY_LOCATION_ID = 'site';
});
afterEach(() => {
  globalThis.fetch = real;
  if (oldKey === undefined) delete process.env.SHOPMONKEY_API_KEY;
  else process.env.SHOPMONKEY_API_KEY = oldKey;
  if (oldLocation === undefined) delete process.env.SHOPMONKEY_LOCATION_ID;
  else process.env.SHOPMONKEY_LOCATION_ID = oldLocation;
});

function mock(pages: Array<Record<string, unknown>>, code = 200) {
  globalThis.fetch = async (input, init) => {
    assert.equal(init?.method, 'GET');
    calls.push(Number(new URL(String(input)).searchParams.get('skip')));
    const p = pages.shift();
    assert.ok(p, 'unexpected extra read');
    return Response.json({ success: true, ...p }, { status: code });
  };
}

async function list(args: Record<string, unknown>) {
  const response = await handlers.list_orders(args);
  if (response.isError) throw new Error(response.content[0].text);
  return JSON.parse(response.content[0].text).map((o: { id: string }) => o.id);
}

it('filters before skip, advances short pages by actual length, stops at a real tail', async () => {
  mock([{ data: [row('old', 'Estimate', true), row('a','RepairOrder')] },
        { data: [row('inv','Invoice'), row('b','RepairOrder')] }, { data: [] }]);
  assert.deepEqual(await list({ status:'RepairOrder', skip:1, limit:3 }), ['b']);
  assert.deepEqual(calls, [0,2,4]);
});

it('rejects inactive, deleted or foreign rows for a scoped active lookup', async () => {
  mock([{data:[row('arch','Estimate',true),{...row('del'),deleted:true},
    {...row('foreign'),locationId:'other'},row('yes')]},{data:[]}]);
  assert.deepEqual(await list({archived:false}),['yes']);
});

it('applies literal order number, status, customer and exact workflow ID together', async () => {
  const good = { ...row('good'), customerId:'X', workflowStatusId:'S', number:'001' };
  mock([{data:[good, {...good,id:'bad',number:'1'}, {...good,id:'wrong',workflowStatusId:'other'},
    {...good,id:'else',customerId:'Y'}]},{data:[]}]);
  assert.deepEqual(await list({customerId:'X',number:'001',workflowStatusId:'S',status:'Estimate'}),['good']);
});

it('matches a safe numeric order number but never coerces a missing or malformed number', async () => {
  mock([{ data: [{ ...row('a'), number: 3 }, { ...row('b'), number: '003' }] }, { data: [] }]);
  assert.deepEqual(await list({ number: '3' }), ['a']);
  for (const number of [undefined, null, ['3'], {}, true, '', ' 3', 3.5, Number.MAX_SAFE_INTEGER + 1]) {
    mock([{ data: [{ ...row('bad'), number }] }, { data: [] }]);
    await assert.rejects(list({ number: '3' }), /missing or invalid/);
  }
});

it('distinguishes null customer and workflow links from missing or invalid IDs', async () => {
  for (const key of ['customerId', 'workflowStatusId']) {
    mock([{ data: [{ ...row('none'), [key]: null }, { ...row('match'), [key]: 'X' }] }, { data: [] }]);
    assert.deepEqual(await list({ [key]: 'X' }), ['match']);
    for (const value of [undefined, '', 12, false, ['X']]) {
      mock([{ data: [{ ...row('bad'), [key]: value }] }, { data: [] }]);
      await assert.rejects(list({ [key]: 'X' }), /missing or invalid ID/);
    }
  }
});

it('keeps native location-only pages and fails if the provider returned a different site', async () => {
  mock([{ data: [row('a')], meta: { skip: 20, hasMore: true, total: 30 } }]);
  assert.deepEqual(await list({ locationId: 'site', skip: 20, limit: 1 }), ['a']);
  assert.deepEqual(calls, [20]);
  mock([{ data: [{ ...row('foreign'), locationId: 'other' }] }]);
  await assert.rejects(list({ locationId: 'site' }), /unexpected branch/);
});

it('scans every report page even with only a location, and counts all rows before filtering', async () => {
  const pages = () => [
    { data: [row('invoice', 'Invoice'), { ...row('elsewhere'), locationId: 'other' }] },
    { data: [row('estimate')], meta: { totalCount: 3, hasMore: false } },
  ];
  mock(pages());
  const report = await orderWindow({ locationId: 'site' }, true);
  assert.deepEqual(calls, [0, 2]);
  assert.equal(report.scannedOrders, 3);
  assert.equal(report.truncated, false);
  assert.deepEqual(report.rows.map(order => order.id), ['estimate', 'invoice']);
  mock(pages());
  const filtered = await orderWindow({ status: 'Estimate' }, true);
  assert.equal(filtered.scannedOrders, 3);
  assert.deepEqual(filtered.rows.map(order => order.id), ['estimate']);
});

it('rejects limited views even outside the requested slice and on native pages', async () => {
  for (const args of [{}, { status: 'Estimate', limit: 1 }]) {
    mock([{ data: [row('a'), { ...row('b', 'Invoice'), limitedView: true }] }, { data: [] }]);
    await assert.rejects(list(args), /limited order view/);
  }
});

it('stops early if the total cannot fit in the remaining scan budget', async () => {
  mock([{ data: [{ ...row('a'), number: 1 }], meta: { total: 10101, hasMore: true } }]);
  await assert.rejects(list({ number: '1', limit: 1 }), /scan limit/);
  assert.deepEqual(calls, [0]);
});

it('rejects rows exceeding a declared total even when the provider claims a final page', async () => {
  for (const key of ['total', 'totalCount']) {
    mock([{ data: [row('a')], meta: { [key]: 0, hasMore: false } }, { data: [] }]);
    await assert.rejects(list({ status: 'Estimate' }));
  }
});

it('does not turn an empty result on the first local filter into a false tail', async () => {
  mock([{data:[row('a','Invoice')]},{data:[row('b')]},{data:[]}]);
  assert.deepEqual(await list({status:'Estimate'}),['b']);
});

it('uses exact IDs for a deterministic page despite unstable within-page order',async()=>{
  mock([{data:[row('z')]},{data:[row('a')]},{data:[]},
        {data:[row('a')]},{data:[row('z')]},{data:[]}]);
  assert.deepEqual(await list({status:'Estimate',limit:1}),['a']);
  assert.deepEqual(await list({status:'Estimate',limit:1,skip:1}),['z']);
});

it('does not return a convincing empty page on replay or contradictory metadata', async () => {
  for(const pages of [
    [{data:[row('a')]},{data:[row('a')]}],
    [{data:[row('a')],meta:{total:4,hasMore:false}}],
    [{data:[row('a')],meta:{hasMore:true}},{data:[]}],
    [{data:[row('a')],meta:{total:2}},{data:[]}],
    [{data:[row('a'),{...row('b'),companyId:'other'}]}],
    [{data:[row('a')],meta:{partial:true}}],
    [{data:[],meta:{errors:['incomplete']}}],
    [{data:[],meta:{incomplete:true}}],
    [{data:[],meta:{nextCursor:'more'}}],
    [{data:[row('a')],truncated:true}],
    [{data:[row('a')],success:'false'}],
    [{data:[row('a')],error:'timeout'}],
    [{data:[{...row('a'),id:''}]}],
  ]) {
    mock(pages);
    await assert.rejects(list({status:'Estimate'}));
  }
});

it('rejects HTTP partial content', async () => {
  mock([{data:[row('one')]}],206);
  await assert.rejects(list({status:'Estimate',limit:1}));
});

it('rejects unsupported or invalid filter arguments before issuing a request',async()=>{
  mock([]);
  for (const input of [{status:'Open'},{skip:-1},{limit:0},{locationId:'  '},{limit:3.5},
                        {startDate:'yesterday'},{archived:'false'},{number:1}]) await assert.rejects(list(input));
  assert.equal(calls.length,0);
});

it('excludes archived orders and invoices when the provider ignores Estimate',async()=>{
  mock([{data:[row('a','Estimate',true),row('b','Invoice'),row('c'),{...row('d'),deleted:true}]},{data:[]}]);
  const response=await reports.report_open_estimates({});
  const result=JSON.parse(response.content[0].text);
  assert.equal(result.count,1);
  assert.equal(result.orders[0].id,'c');
});

it('never certifies an early matching prefix when a later read fails', async () => {
  mock([{data:[row('one')]},{data:[],success:false}]);
  await assert.rejects(list({status:'Estimate',limit:1}));
});
