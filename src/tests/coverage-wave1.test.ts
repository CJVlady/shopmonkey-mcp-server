import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createServer } from '../server.js';
import { shopmonkeyRequest } from '../client.js';

const C='company-test', L='location-test';
const originalFetch=globalThis.fetch;
let calls: {method:string,path:string,query:URLSearchParams,body?:string}[]=[];
let response: unknown={success:true,data:[]};
let status=200;
let client:Client;
let server:ReturnType<typeof createServer>;
before(async()=>{
  process.env.SHOPMONKEY_API_KEY='fixture-only';
  process.env.SHOPMONKEY_COMPANY_ID=C;
  process.env.SHOPMONKEY_LOCATION_ID=L;
  process.env.MCP_ENABLE_WRITES='false';
  globalThis.fetch=(async(input:string|URL|Request,init?:RequestInit)=>{
    const u=new URL(input instanceof Request?input.url:String(input));
    calls.push({method:init?.method||'GET',path:u.pathname,query:u.searchParams,body:init?.body?String(init.body):undefined});
    return new Response(JSON.stringify(response),{status,headers:{'Content-Type':'application/json','Retry-After':'0'}});
  }) as typeof fetch;
  server=createServer();client=new Client({name:'fixture',version:'1'});
  const [a,b]=InMemoryTransport.createLinkedPair();
  await server.connect(a);await client.connect(b);
});
after(async()=>{await client?.close();await server?.close();globalThis.fetch=originalFetch;});
function reset(data:unknown, code=200) {calls=[];response={success:true,data};status=code;}
const newReads=[
 ['list_inspections','/v3/inspection'],['get_inspection','/v3/inspection/i'],
 ['list_inspection_items','/v3/inspection/item'],['get_inspection_item','/v3/inspection/item/i'],
 ['list_inspection_quicknotes','/v3/inspection/item/quicknote'],
 ['list_inspection_templates','/v3/inspection_template'],['get_inspection_template','/v3/inspection_template/i'],
 ['list_purchase_orders','/v3/purchase_order'],['get_purchase_order','/v3/purchase_order/i'],
 ['list_roles','/v3/role'],['get_role','/v3/role/i'],
 ['list_labor_rates','/v3/labor_rate'],['get_labor_rate','/v3/labor_rate/i'],
 ['list_vendors','/v3/vendor'],['get_vendor','/v3/vendor/i'],
 ['list_inventory_categories','/v3/inventory_category'],['get_inventory_category','/v3/inventory_category/i'],
] as const;
test('new documented read tools are registered with write tools still hidden', async()=>{
  const found=(await client.listTools()).tools.map(x=>x.name);
  for(const [name] of newReads) assert.ok(found.includes(name),name);
  assert.ok(!found.includes('create_order'));
  assert.equal(found.length,76);
  assert.equal(new Set(found).size,found.length);
});
for(const [name,path] of newReads) test('scoped route '+name,async()=>{
  const record={id:'i',companyId:C,locationId:L,orderId:'o',inspectionId:'j'};
  reset(name.startsWith('list_')?[record]:record);
  const args:Record<string,unknown>=name.startsWith('get_')?{id:'i'}:{limit:5,skip:0};
  if(name==='list_inspection_items')args.inspectionId='j';
  if(name==='list_inspections')args.orderId='o';
  const result=await client.callTool({name,arguments:args});
  assert.equal(result.isError===true,false,JSON.stringify(result));
  assert.equal(calls.length,1);
  assert.equal(calls[0].method,'GET');
  assert.equal(calls[0].path,path);
  if(name.startsWith('list_')) assert.equal(calls[0].query.get('limit'),'5');
});
test('foreign location or company fails closed and returns no foreign record',async()=>{
  reset({id:'i',companyId:C,locationId:'foreign',secret:'not-for-client'});
  let r=await client.callTool({name:'get_inspection',arguments:{id:'i'}});
  assert.equal(r.isError,true);
  assert.ok(!JSON.stringify(r).includes('not-for-client'));
  reset([{id:'i',companyId:'foreign',locationId:L}]);
  r=await client.callTool({name:'list_inspections',arguments:{orderId:'o'}});
  assert.equal(r.isError,true);
});
test("roles keep Shopmonkey's built-in roles (no company) but still refuse another company's role",async()=>{
  reset([{id:'admin',name:'Admin',companyId:null},{id:'own',name:'Owner',companyId:C}]);
  let r=await client.callTool({name:'list_roles',arguments:{}});
  assert.equal(r.isError===true,false,JSON.stringify(r));
  const body=JSON.parse((r.content as Array<{text:string}>)[0].text);
  assert.equal(body.rows.length,2);
  assert.equal(body.shopmonkeyBuiltInRows,1);
  reset([{id:'x',name:'Theirs',companyId:'foreign'}]);
  r=await client.callTool({name:'list_roles',arguments:{}});
  assert.equal(r.isError,true);
  reset({id:'admin',name:'Admin',companyId:null});
  r=await client.callTool({name:'get_role',arguments:{id:'admin'}});
  assert.equal(r.isError===true,false,JSON.stringify(r));
  reset({id:'x',name:'Theirs',companyId:'foreign'});
  r=await client.callTool({name:'get_role',arguments:{id:'x'}});
  assert.equal(r.isError,true);
  reset([{id:'i',companyId:null,locationId:L}]);
  r=await client.callTool({name:'list_inspections',arguments:{}});
  assert.equal(r.isError,true);
});
test('foreign inspection parent fails closed',async()=>{
  reset([{id:'i',companyId:C,locationId:L,inspectionId:'wrong'}]);
  const r=await client.callTool({name:'list_inspection_items',arguments:{inspectionId:'j'}});
  assert.equal(r.isError,true);
});
test('missing company configuration blocks new reads without provider call',async()=>{
  reset([]);delete process.env.SHOPMONKEY_COMPANY_ID;
  try {const r=await client.callTool({name:'list_inspection_templates',arguments:{}});assert.equal(r.isError,true);assert.equal(calls.length,0);}
  finally {process.env.SHOPMONKEY_COMPANY_ID=C;}
});
test('unexpected query parameters and invalid pagination do not reach provider',async()=>{
  reset([]);
  const r=await client.callTool({name:'list_inspection_templates',arguments:{limit:101,where:{locationId:'foreign'}}});
  assert.equal(r.isError,true);assert.equal(calls.length,0);
});
test('ambiguous mutation response is never automatically retried',async()=>{
  reset({},503);
  await assert.rejects(()=>shopmonkeyRequest('POST','/order',{name:'fixture'}),/uncertain|reconcile/i);
  assert.equal(calls.length,1);
});
