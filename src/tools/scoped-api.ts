import type { Tool } from '@modelcontextprotocol/sdk/types.js';
import type { ToolHandlerMap } from '../types/tools.js';
import { shopmonkeyRequestWithMeta, getDefaultLocationId, sanitizePathParam } from '../client.js';
import { requireEvidence, positiveInteger, pageTotal } from './read-page.js';

// builtIns: Shopmonkey's own records (the stock Admin, Service Writer and Technician roles) come back with companyId null.
// They belong to no shop, so they are not another company's data; they are kept and counted.
type Spec={name:string,path:string,detail?:boolean,companyOnly?:boolean,builtIns?:boolean,parent?:'orderId'|'inspectionId',requiredParent?:boolean};
const specs: Spec[]=[
 {name:'list_inspections',path:'/inspection',parent:'orderId'},
 {name:'get_inspection',path:'/inspection',detail:true},
 {name:'list_inspection_items',path:'/inspection/item',parent:'inspectionId',requiredParent:true},
 {name:'get_inspection_item',path:'/inspection/item',detail:true},
 {name:'list_inspection_quicknotes',path:'/inspection/item/quicknote'},
 {name:'list_inspection_templates',path:'/inspection_template'},
 {name:'get_inspection_template',path:'/inspection_template',detail:true},
 {name:'list_purchase_orders',path:'/purchase_order',parent:'orderId'},
 {name:'get_purchase_order',path:'/purchase_order',detail:true},
 {name:'list_roles',path:'/role',companyOnly:true,builtIns:true},
 {name:'get_role',path:'/role',companyOnly:true,builtIns:true,detail:true},
 {name:'list_labor_rates',path:'/labor_rate'},
 {name:'get_labor_rate',path:'/labor_rate',detail:true},
 {name:'list_vendors',path:'/vendor'},
 {name:'get_vendor',path:'/vendor',detail:true},
 {name:'list_inventory_categories',path:'/inventory_category'},
 {name:'get_inventory_category',path:'/inventory_category',detail:true},
];

function identifier(value:unknown):string{
 requireEvidence(typeof value==='string'&&/^[A-Za-z0-9_-]{1,128}$/.test(value),'invalid scope or record identifier');
 return value;
}
function scope(){
 const company=identifier(process.env.SHOPMONKEY_COMPANY_ID);
 const location=identifier(getDefaultLocationId());
 return {company,location};
}
function object(value:unknown):Record<string,unknown>{
 requireEvidence(value!==null&&typeof value==='object'&&!Array.isArray(value),'unexpected record shape');
 return value as Record<string,unknown>;
}
function checkRecord(value:unknown,spec:Spec,company:string,location:string,parent?:string,expectedId?:string){
 const row=object(value);
 identifier(row.id);
 requireEvidence(row.companyId===company||(spec.builtIns===true&&row.companyId===null),'company scope mismatch or absent');
 if(!spec.companyOnly)requireEvidence(row.locationId===location,'location scope mismatch or absent');
 if(expectedId)requireEvidence(row.id===expectedId,'record identity mismatch');
 if(parent&&spec.parent)requireEvidence(row[spec.parent]===parent,'parent identity mismatch or absent');
 // Do not treat embedded lines as independently verified. Reject explicit foreign
 // scope/parent before returning them; preserve missing evidence for callers.
 for(const key of ['items','parts','tires','fees','statusDetails']){
   if(!Array.isArray(row[key]))continue;
   for(const value of row[key]){
     const child=object(value);
     if(child.companyId!==undefined&&child.companyId!==null)requireEvidence(child.companyId===company,'embedded company scope mismatch');
     if(child.locationId!==undefined&&child.locationId!==null)requireEvidence(child.locationId===location,'embedded location scope mismatch');
     if(spec.name==='get_inspection'&&key==='items'&&child.inspectionId!==undefined)
       requireEvidence(child.inspectionId===row.id,'embedded inspection parent mismatch');
     if(spec.name==='get_purchase_order'&&['parts','tires','fees'].includes(key)&&child.purchaseOrderId!==undefined)
       requireEvidence(child.purchaseOrderId===row.id,'embedded PO parent mismatch');
   }
 }
 return row;
}
function schema(spec:Spec):Tool['inputSchema']{
 const properties:Record<string,object>={};
 const required:string[]=[];
 if(spec.detail){properties.id={type:'string',description:'Exact native record ID',pattern:'^[A-Za-z0-9_-]{1,128}$'};required.push('id');}
 else {
   properties.limit={type:'integer',minimum:1,maximum:100,description:'Page size, maximum 100 (default 25)'};
   properties.skip={type:'integer',minimum:0,description:'Provider row offset (default 0)'};
   if(spec.parent){properties[spec.parent]={type:'string',description:'Exact native parent record ID',pattern:'^[A-Za-z0-9_-]{1,128}$'};if(spec.requiredParent)required.push(spec.parent);}
 }
 return {type:'object',properties,additionalProperties:false,required};
}
export const definitions:Tool[]=specs.map(s=>({
 name:s.name,
 description:'Read-only documented Shopmonkey GET '+s.path+(s.detail?'/:id':'')+
 '. Requires configured company and location scope; rejects conflicting records. List results include page coverage, not a full enumeration. Embedded evidence and provider permissions require independent checks.',
 inputSchema:schema(s)
}));
export const handlers:ToolHandlerMap=Object.fromEntries(specs.map(spec=>[spec.name,async(args:Record<string,unknown>)=>{
 const {company,location}=scope();
 const allowed=new Set(spec.detail?['id']:['limit','skip',...(spec.parent?[spec.parent]:[])]);
 requireEvidence(Object.keys(args).every(k=>allowed.has(k)),'unsupported argument');
 if(spec.detail){
   const recordId=identifier(args.id);
   const {data}=await shopmonkeyRequestWithMeta<unknown>('GET',spec.path+'/'+sanitizePathParam(recordId));
   const row=checkRecord(data,spec,company,location,undefined,recordId);
   return {content:[{type:'text',text:JSON.stringify({record:row,scope:{companyId:company,locationId:spec.companyOnly?null:location},embeddedCoverage:'not_independently_verified'})}]};
 }
 const limit=positiveInteger(args.limit??25,1), skip=positiveInteger(args.skip??0,0);
 requireEvidence(limit<=100,'page size exceeds 100');
 const parent=spec.parent&&args[spec.parent]!==undefined?identifier(args[spec.parent]):undefined;
 requireEvidence(!spec.requiredParent||parent,'required parent missing');
 const where:Record<string,string>={companyId:company};
 if(!spec.companyOnly)where.locationId=location;
 if(parent&&spec.parent)where[spec.parent]=parent;
 const {data,meta}=await shopmonkeyRequestWithMeta<unknown>('GET',spec.path,undefined,{limit:String(limit),skip:String(skip),where:JSON.stringify(where)});
 requireEvidence(Array.isArray(data)&&data.length<=limit,'unexpected list page');
 const rows=data.map(r=>checkRecord(r,spec,company,location,parent));
 requireEvidence(new Set(rows.map(r=>r.id)).size===rows.length,'duplicate native IDs in page');
 const total=pageTotal(meta,skip,rows.length);
 const builtIns=spec.builtIns?{shopmonkeyBuiltInRows:rows.filter(r=>r.companyId===null).length}:{};
 return {content:[{type:'text',text:JSON.stringify({rows,scope:where,requested:{limit,skip},nextSkip:skip+rows.length,coverage:'page_only',total:total??null,hasMore:meta?.hasMore??null,emptyPageObserved:rows.length===0,...builtIns})}]};
}]));
