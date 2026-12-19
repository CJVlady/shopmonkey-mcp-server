import type { Tool, ToolHandlerMap, ToolResponse } from '../types/tools.js';
import { markNote } from '../agent-mark.js';
import { findRoute, type RouteSpec } from '../catalog/index.js';
import { PO_RECEIVE_ROUTE, RETURN_REASON } from '../catalog/webapp-routes.js';
import { executeRoute } from './api.js';

// Receiving a purchase order and creating part or core returns. Shopmonkey publishes no route for either; these
// tools send what the web app sends (build 8fd85031, read from its code): the PO form saved whole with new received
// quantities, and POST /part_return from an order line. Each tool reads the record first and refuses anything the
// app would not allow, so nothing it sends can change more than the named lines.

const ok = (value: unknown): ToolResponse => ({ content: [{ type: 'text', text: JSON.stringify(value) }] });
const fail = (text: string): ToolResponse => ({ content: [{ type: 'text', text: `Error: ${text}` }], isError: true });

type Rec = Record<string, unknown>;
const isRec = (v: unknown): v is Rec => v !== null && typeof v === 'object' && !Array.isArray(v);
const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
const same = (a: number, b: number) => Math.abs(a - b) < 1e-9;
const text = (v: unknown, max: number) => typeof v === 'string' && v.trim().length > 0 && v.length <= max;

function route(routeId: string): RouteSpec {
  const r = findRoute({ routeId });
  if (!r) throw new Error(`purchasing tools need ${routeId} in the catalog`);
  return r;
}

/** Runs one catalog request and returns its data, or the tool response that explains the failure. */
async function call(spec: RouteSpec, input: Parameters<typeof executeRoute>[1]): Promise<{ data: unknown; raw: Rec } | { error: ToolResponse }> {
  const res = await executeRoute(spec, input);
  if (res.isError) return { error: res };
  const raw = JSON.parse(res.content[0].text) as Rec;
  return { data: raw.data, raw };
}

// ── receive_purchase_order ───────────────────────────────────────────────────

/** The keys of the PO form the app saves (externalNumber left out: see PO_RECEIVE_ROUTE). */
const PO_FORM_KEYS = ['customGst', 'customHst', 'customPst', 'customTax', 'fees', 'invoiceNumber', 'note', 'orderId', 'parts', 'status', 'tires', 'vendorId'];

export interface ReceivePlan {
  body: Rec;
  changes: Array<{ lineId: string; kind: 'part' | 'tire'; name: unknown; ordered: number; receivedBefore: number; receivedAfter: number }>;
  statusBefore: string;
  statusAfter: string;
}

/**
 * Builds the app's PO save from a PO as read: only receivedQuantity on the named lines changes, the status follows the
 * app's rule (everything received: Fulfilled; more received than before: Received), every other value is copied as
 * read. Returns an error text for anything the app would not allow.
 */
export function planReceive(po: Rec, lines: Array<{ lineId: string; receivedQuantity: number }>, invoiceNumber?: string): ReceivePlan | string {
  const status = typeof po.status === 'string' ? po.status : '';
  if (!Array.isArray(po.parts) || !Array.isArray(po.tires)) return 'Shopmonkey answered the purchase order without its part and tire lines; nothing was sent';
  if (status === 'Cancelled') return `PO ${po.number ?? po.id} is cancelled; nothing was received`;
  if (status === 'Draft' && typeof po.provider === 'string' && po.provider) {
    return `PO ${po.number ?? po.id} is a ${po.provider} draft: place it through ${po.provider} first (the app does not receive an unplaced provider order)`;
  }
  const wanted = new Map(lines.map(l => [l.lineId, l.receivedQuantity]));
  const known = new Map<string, { line: Rec; kind: 'part' | 'tire' }>();
  for (const line of po.parts as unknown[]) if (isRec(line) && typeof line.id === 'string') known.set(line.id, { line, kind: 'part' });
  for (const line of po.tires as unknown[]) if (isRec(line) && typeof line.id === 'string') known.set(line.id, { line, kind: 'tire' });
  const errors: string[] = [];
  const changes: ReceivePlan['changes'] = [];
  for (const [lineId, received] of wanted) {
    const hit = known.get(lineId);
    if (!hit) { errors.push(`line ${lineId} is not on this PO (lines: ${[...known.keys()].join(', ') || 'none'})`); continue; }
    const ordered = num(hit.line.quantity);
    const before = num(hit.line.receivedQuantity);
    if (hit.line.status === 'Cancelled' || ordered <= 0) { errors.push(`line ${lineId} is cancelled`); continue; }
    if (received > ordered + 1e-9) { errors.push(`line ${lineId}: received ${received} is more than the ${ordered} ordered`); continue; }
    if (received < before - 1e-9) { errors.push(`line ${lineId}: ${before} already received; lowering it is not a receive (stock may already be used): do it in the Shopmonkey app`); continue; }
    if (!same(received, before)) changes.push({ lineId, kind: hit.kind, name: hit.line.name, ordered, receivedBefore: before, receivedAfter: received });
  }
  if (errors.length) return `nothing was sent:\n- ${errors.join('\n- ')}`;
  const invoiceChanges = invoiceNumber !== undefined && invoiceNumber !== po.invoiceNumber;
  if (!changes.length && !invoiceChanges) return 'nothing to change: every named line already has that received quantity';

  const relined = (arr: unknown[]) => arr.map(line => (isRec(line) && typeof line.id === 'string' && wanted.has(line.id) && !same(wanted.get(line.id)!, num(line.receivedQuantity)))
    ? { ...line, receivedQuantity: wanted.get(line.id) }
    : line);
  const parts = relined(po.parts as unknown[]);
  const tires = relined(po.tires as unknown[]);
  // The app's rule (eP): everything received is Fulfilled, more received than before is Received. A cancelled line
  // is a line of quantity 0 there, so it counts for nothing; a line stored as Cancelled is left out the same way.
  const live = (arr: unknown[]) => arr.filter(isRec).filter(l => l.status !== 'Cancelled' && num(l.quantity) > 0);
  const all = live([...parts, ...tires]);
  const ordered = all.reduce((s, l) => s + num(l.quantity), 0);
  const receivedBefore = live([...(po.parts as unknown[]), ...(po.tires as unknown[])]).reduce((s, l) => s + num(l.receivedQuantity), 0);
  const receivedAfter = all.reduce((s, l) => s + num(l.receivedQuantity), 0);
  const statusAfter = receivedAfter > 0 && same(ordered, receivedAfter) ? 'Fulfilled' : receivedAfter > receivedBefore + 1e-9 ? 'Received' : status;
  // The app receives a draft only in full (its status menu takes a draft straight to Fulfilled); a partial receive
  // leaves a draft a draft there, so it is refused here rather than producing a state the app cannot.
  if (status === 'Draft' && changes.length && statusAfter !== 'Fulfilled') {
    return `PO ${po.number ?? po.id} is a draft: the app receives a draft only in full. Receive every line in full, or mark it Ordered in the Shopmonkey app first; nothing was sent`;
  }

  const body: Rec = {};
  for (const key of PO_FORM_KEYS) {
    // A null stays null by being left out: the PUT keeps fields it is not sent.
    if (po[key] !== undefined && po[key] !== null) body[key] = po[key];
  }
  body.parts = parts;
  body.tires = tires;
  body.status = statusAfter;
  if (invoiceNumber !== undefined) body.invoiceNumber = invoiceNumber;
  return { body, changes, statusBefore: status, statusAfter };
}

/**
 * Compares the PO Shopmonkey answered with what was sent and with the PO as read: Shopmonkey ignores what it does not
 * take, without an error, and a whole-form save could touch more than the named lines. A field the answer leaves out
 * is not judged.
 */
export function verifyReceive(answer: unknown, plan: ReceivePlan, before: Rec): { verified: boolean; differences: string[] } {
  if (!isRec(answer) || !Array.isArray(answer.parts) || !Array.isArray(answer.tires)) {
    return { verified: false, differences: ['the answer has no line list: read the PO with get_purchase_order'] };
  }
  const differences: string[] = [];
  const show = (v: unknown) => JSON.stringify(v ?? null);
  const expect = { number: before.number, note: before.note, invoiceNumber: plan.body.invoiceNumber ?? before.invoiceNumber, vendorId: before.vendorId };
  for (const [key, want] of Object.entries(expect)) {
    if (key in answer && show(answer[key]) !== show(want)) differences.push(`${key} is ${show(answer[key])}, was ${show(want)}`);
  }
  if (answer.status !== plan.statusAfter) differences.push(`status is ${String(answer.status)}, sent ${plan.statusAfter}`);
  const named = new Set(plan.changes.map(c => c.lineId));
  const back = new Map([...answer.parts, ...answer.tires].filter(isRec).map(l => [l.id, l]));
  const sentLines = [...(plan.body.parts as unknown[]), ...(plan.body.tires as unknown[])].filter(isRec);
  for (const sent of sentLines) {
    const id = String(sent.id);
    const got = back.get(sent.id);
    if (!got) { differences.push(`line ${id} is missing from the answer`); continue; }
    if (!same(num(got.receivedQuantity), num(sent.receivedQuantity))) differences.push(`line ${id}: received ${num(got.receivedQuantity)}, sent ${num(sent.receivedQuantity)}`);
    if (!same(num(got.quantity), num(sent.quantity))) differences.push(`line ${id}: ordered ${num(got.quantity)}, was ${num(sent.quantity)}`);
    if (named.has(id)) continue;
    // A line that was not named must come back as it was read.
    for (const key of ['costCents', 'name', 'number', 'returnedQuantity']) {
      if (key in got && show(got[key]) !== show(sent[key])) differences.push(`line ${id} (not named): ${key} is ${show(got[key])}, was ${show(sent[key])}`);
    }
  }
  const sentIds = new Set(sentLines.map(l => l.id));
  for (const id of back.keys()) if (!sentIds.has(id)) differences.push(`line ${String(id)} is new in the answer`);
  return { verified: differences.length === 0, differences };
}

const PO_GET = () => route('GET /purchase_order/:id');

// ── stock check ──────────────────────────────────────────────────────────────
// Since September 2026 Shopmonkey moves inventory quantity and cost when a received quantity is saved on a line linked
// to inventory. The PO answer does not show that, so the tool reads each linked inventory record before and after the
// save and checks that its quantity rose by exactly what was received. Cost is reported, not judged: the shop's costing
// method (manual, average, FIFO, LIFO) decides it.

export interface StockLink { kind: 'part' | 'tire'; inventoryId: string; expectedChange: number; lineIds: string[] }

export function stockLinks(po: Rec, plan: ReceivePlan): StockLink[] {
  const byLine = new Map<string, Rec>();
  for (const line of [...(po.parts as unknown[]), ...(po.tires as unknown[])]) if (isRec(line) && typeof line.id === 'string') byLine.set(line.id, line);
  const links = new Map<string, StockLink>();
  for (const c of plan.changes) {
    const line = byLine.get(c.lineId);
    const inventoryId = c.kind === 'part' ? line?.inventoryPartId : line?.inventoryTireId;
    if (typeof inventoryId !== 'string' || !inventoryId) continue;
    const key = `${c.kind}:${inventoryId}`;
    const link = links.get(key) ?? { kind: c.kind, inventoryId, expectedChange: 0, lineIds: [] };
    link.expectedChange += c.receivedAfter - c.receivedBefore;
    link.lineIds.push(c.lineId);
    links.set(key, link);
  }
  return [...links.values()];
}

const STOCK_FIELDS = ['quantity', 'availableQuantity', 'onPurchaseOrderQuantity', 'averageCostCents', 'wholesaleCostCents', 'costCents'] as const;
type StockRead = Partial<Record<(typeof STOCK_FIELDS)[number], number>> | string;

async function readStock(link: StockLink): Promise<StockRead> {
  const res = await call(route(link.kind === 'part' ? 'GET /inventory_part/:id' : 'GET /inventory_tire/:id'), { pathParams: { id: link.inventoryId } })
    .catch((e: unknown) => ({ error: fail(e instanceof Error ? e.message : String(e)) }));
  if ('error' in res || !isRec(res.data)) return 'could not be read';
  const out: Partial<Record<(typeof STOCK_FIELDS)[number], number>> = {};
  for (const f of STOCK_FIELDS) if (typeof res.data[f] === 'number') out[f] = res.data[f] as number;
  return out;
}

export function checkStock(link: StockLink, before: StockRead, after: StockRead): { row: Rec; difference: string | null } {
  const label = `inventory ${link.kind} ${link.inventoryId}`;
  const row: Rec = { kind: link.kind, inventoryId: link.inventoryId, lines: link.lineIds, expectedChange: link.expectedChange, before, after };
  if (typeof before === 'string' || typeof after === 'string') {
    return { row, difference: `${label}: stock ${typeof before === 'string' ? 'before' : 'after'} the save ${typeof before === 'string' ? before : after}; check it in the Shopmonkey app` };
  }
  if (typeof before.quantity !== 'number' || typeof after.quantity !== 'number') return { row, difference: `${label}: Shopmonkey answered without a quantity; check it in the Shopmonkey app` };
  const moved = after.quantity - before.quantity;
  row.actualChange = moved;
  return { row, difference: same(moved, link.expectedChange) ? null : `${label}: quantity moved ${moved}, expected ${link.expectedChange}; check stock and cost in the Shopmonkey app` };
}

async function receivePurchaseOrder(args: Rec): Promise<ToolResponse> {
  const { id, lines, invoiceNumber, dryRun, expectedUpdatedDate } = args;
  if (!text(id, 128)) return fail('id must be the purchase order id');
  if (!Array.isArray(lines) || lines.length === 0 || lines.length > 200) return fail('lines must list 1 to 200 lines: [{ lineId, receivedQuantity }]');
  const parsed: Array<{ lineId: string; receivedQuantity: number }> = [];
  for (const [i, l] of lines.entries()) {
    if (!isRec(l) || !text(l.lineId, 128) || typeof l.receivedQuantity !== 'number' || !Number.isFinite(l.receivedQuantity) || l.receivedQuantity < 0
      || Object.keys(l).some(k => k !== 'lineId' && k !== 'receivedQuantity')) {
      return fail(`lines[${i}] must be { lineId, receivedQuantity } with receivedQuantity a number of 0 or more (the total received on that line, not the change)`);
    }
    if (parsed.some(p => p.lineId === l.lineId)) return fail(`line ${String(l.lineId)} is named twice`);
    parsed.push({ lineId: String(l.lineId), receivedQuantity: l.receivedQuantity });
  }
  if (invoiceNumber !== undefined && (typeof invoiceNumber !== 'string' || !invoiceNumber.trim() || invoiceNumber.length > 21)) return fail("invoiceNumber must be text of 1 to 21 characters (the app's limit)");
  if (dryRun !== undefined && typeof dryRun !== 'boolean') return fail('dryRun must be true or false');
  if (expectedUpdatedDate !== undefined && !text(expectedUpdatedDate, 64)) return fail('expectedUpdatedDate must be the updatedDate a dry run or a read returned');

  const read = await call(PO_GET(), { pathParams: { id } });
  if ('error' in read) return read.error;
  if (!isRec(read.data)) return fail('Shopmonkey answered the PO read without a record; nothing was sent');
  // The PUT cannot be made conditional at Shopmonkey: the closest check is the PO read right before the write.
  if (expectedUpdatedDate !== undefined && read.data.updatedDate !== expectedUpdatedDate) {
    return fail(`PO ${String(read.data.number ?? id)} changed since ${String(expectedUpdatedDate)} (now ${String(read.data.updatedDate)}): read it again before receiving; nothing was sent`);
  }
  const plan = planReceive(read.data, parsed, invoiceNumber as string | undefined);
  if (typeof plan === 'string') return fail(plan);
  const request = { method: 'PUT', path: `/v3/purchase_order/${encodeURIComponent(String(id))}` };
  const summary = { po: read.data.number ?? id, updatedDate: read.data.updatedDate ?? null, statusBefore: plan.statusBefore, statusAfter: plan.statusAfter, received: plan.changes };
  const links = stockLinks(read.data, plan);
  const stockNote = links.length ? { stock: links.map(l => ({ kind: l.kind, inventoryId: l.inventoryId, lines: l.lineIds, expectedChange: l.expectedChange })) } : {};
  if (dryRun === true) return ok({ dryRun: true, sent: false, ...summary, ...stockNote, request, body: plan.body });

  const stockBefore = await Promise.all(links.map(readStock));
  const write = await call(PO_RECEIVE_ROUTE, { pathParams: { id }, body: plan.body });
  if ('error' in write) return write.error;
  const po = verifyReceive(write.data, plan, read.data);
  const stockAfter = await Promise.all(links.map(readStock));
  const stock = links.map((l, i) => checkStock(l, stockBefore[i], stockAfter[i]));
  const differences = [...po.differences, ...stock.map(c => c.difference).filter((d): d is string => d !== null)];
  return ok({
    executed: true, ...summary, verified: differences.length === 0, differences,
    ...(links.length ? { stock: stock.map(c => c.row) } : {}),
    route: write.raw.route, request: write.raw.request,
    ...(write.raw.scopeWarning ? { scopeWarning: write.raw.scopeWarning } : {}),
    data: write.data ?? null,
  });
}

// ── create_part_return ──────────────────────────────────────────────────────

/**
 * Who the return goes back to, for its note. Shopmonkey's return has no vendor field: the order screen shows the line's
 * vendor, and a line with only a PO link leaves it empty, so vendor credits are tracked in the note (Shopmonkey's own
 * advice). Lookups that fail leave a gap in the note; they never block the return.
 */
async function returnContext(vendorId: string | undefined, poPartId: string | undefined): Promise<{ vendor: string | null; po: string | null; vendorOrder: string | null; gaps: string[]; vendorMismatch: boolean }> {
  const out = { vendor: null as string | null, po: null as string | null, vendorOrder: null as string | null, gaps: [] as string[], vendorMismatch: false };
  // Any thrown error (a refusal, the outage circuit, a rate-limit hold) only leaves a gap here: the POST that follows
  // meets the same condition on its own and reports it.
  const softCall = (spec: RouteSpec, input: Parameters<typeof executeRoute>[1]) => call(spec, input).catch(() => ({ error: true as const }));
  if (poPartId) {
    const line = await softCall(route('GET /purchase_order_part/:id'), { pathParams: { id: poPartId } });
    const poId = !('error' in line) && isRec(line.data) && typeof line.data.purchaseOrderId === 'string' ? line.data.purchaseOrderId : null;
    if (!poId) out.gaps.push('the PO line could not be read');
    else {
      const po = await softCall(PO_GET(), { pathParams: { id: poId } });
      if ('error' in po || !isRec(po.data)) out.gaps.push('the PO could not be read');
      else {
        out.po = po.data.number != null ? String(po.data.number) : null;
        const vendor = isRec(po.data.vendor) && typeof po.data.vendor.name === 'string' ? po.data.vendor.name : null;
        if (vendor) out.vendor = vendor;
        // The return's vendor field comes from the line; the note names the PO's vendor, who was paid for the part.
        if (vendor && vendorId && typeof po.data.vendorId === 'string' && po.data.vendorId !== vendorId) out.vendorMismatch = true;
        const pd = isRec(po.data.providerData) && isRec(po.data.providerData.smPayload) && isRec(po.data.providerData.smPayload.order) ? po.data.providerData.smPayload.order : null;
        if (pd && pd.poNumber != null) out.vendorOrder = String(pd.poNumber);
      }
    }
  }
  if (!out.vendor && vendorId) {
    const v = await softCall(route('GET /vendor/:id'), { pathParams: { id: vendorId } });
    if (!('error' in v) && isRec(v.data) && typeof v.data.name === 'string') out.vendor = v.data.name;
    else out.gaps.push('the vendor could not be read');
  }
  return out;
}

/** The note's first line: vendor, PO and vendor order, the credit and the invoice; then the caller's own note. */
export function returnNote(ctx: { vendor: string | null; po: string | null; vendorOrder: string | null }, amountCents: number, invoice: string | undefined, note: string | undefined): string {
  const head = [
    `Vendor ${ctx.vendor ?? 'unknown'}`,
    ctx.po ? `PO ${ctx.po}${ctx.vendorOrder ? ` (vendor order ${ctx.vendorOrder})` : ''}` : null,
    `credit USD ${(amountCents / 100).toFixed(2)}`,
    invoice?.trim() ? `invoice ${invoice.trim()}` : null,
  ].filter(Boolean).join('; ');
  return note?.trim() ? `${head}\n${note.trim()}` : head;
}

const RETURN_NOTE_MAX = 2000;

async function createPartReturn(args: Rec): Promise<ToolResponse> {
  const { orderId, partId, type, quantity, amountCents, reason, note, referenceId, vendorInvoiceNumber, status } = args;
  if (!text(orderId, 128) || !text(partId, 128)) return fail('orderId and partId must name the order and its part line');
  if (type !== 'Part' && type !== 'Core') return fail('type must be Part or Core');
  if (typeof quantity !== 'number' || !Number.isInteger(quantity) || quantity <= 0) return fail('quantity must be a whole number above 0');
  if (amountCents !== undefined && (typeof amountCents !== 'number' || !Number.isInteger(amountCents) || amountCents < 0)) return fail('amountCents must be whole cents, 0 or more');
  if (type === 'Core' && amountCents === undefined) return fail('a core return needs amountCents: the core charge to get back (from the vendor invoice or the PO core fee)');
  if (reason !== undefined && (type === 'Core' || !RETURN_REASON.includes(reason as string))) {
    return fail(type === 'Core' ? 'reason is for part returns only' : `reason must be one of: ${RETURN_REASON.join(', ')}`);
  }
  if (status !== undefined && status !== 'NotReady' && status !== 'Ready') return fail('status at creation is NotReady or Ready; move it along with update_part_return');
  for (const [name, v] of Object.entries({ note, referenceId, vendorInvoiceNumber })) {
    if (v !== undefined && (typeof v !== 'string' || v.length > 2000)) return fail(`${name} must be text`);
  }

  const read = await call(route('GET /order/:orderId/part'), { pathParams: { orderId } });
  if ('error' in read) return read.error;
  const line = Array.isArray(read.data) ? read.data.find(p => isRec(p) && p.id === partId) as Rec | undefined : undefined;
  if (!line) return fail(`order ${String(orderId)} has no part line ${String(partId)}; nothing was sent`);
  const lineQty = num(line.quantity);
  if (quantity > lineQty) return fail(`the line has ${lineQty}; a return of ${quantity} is more than that`);
  const vendorId = typeof line.vendorId === 'string' && line.vendorId ? line.vendorId : undefined;
  const purchaseOrderPartId = typeof line.purchaseOrderPartId === 'string' && line.purchaseOrderPartId ? line.purchaseOrderPartId : undefined;
  if (!vendorId && !purchaseOrderPartId) {
    return fail('the part line has no vendor and no purchase order: Shopmonkey takes the return\'s vendor from the line, so set its vendor first');
  }
  const warnings: string[] = vendorId ? [] : ['the line has no vendor of its own, only a PO link: Shopmonkey leaves the return\'s vendor empty, so the note names it'];
  // The order screen holds one return per part line: with one open it shows that return, not the buttons. The same
  // check keeps a retried call from making a second return.
  const existing = await call(route('POST /part_return/search'), { body: { where: { partId: { in: [partId] } } } });
  if ('error' in existing) return existing.error;
  const open = Array.isArray(existing.data) ? existing.data.find(r => isRec(r) && r.partId === partId) as Rec | undefined : undefined;
  if (open) {
    return fail(`part line ${String(partId)} already has return ${String(open.id)} (${String(open.returnType)}, ${String(open.status)}): change it with update_part_return, or remove it with delete_part_return first`);
  }

  // The app's defaults: a part return is worth the line's cost for the quantity; returns start Not Ready.
  const amount = amountCents !== undefined ? amountCents as number : Math.round(num(line.wholesaleCostCents) * quantity);
  const context = await returnContext(vendorId, purchaseOrderPartId);
  if (context.gaps.length) warnings.push(`${context.gaps.join('; ')}: the note may lack the vendor or PO`);
  if (context.vendorMismatch) warnings.push(`the line's vendor is not the PO's vendor: the note names the PO's vendor (${context.vendor}), the return's vendor field shows the line's`);
  // The writing agent's letter goes first (src/agent-mark.ts), as on internal notes.
  const fullNote = markNote(returnNote(context, amount, vendorInvoiceNumber as string | undefined, note as string | undefined));
  if (fullNote.length > RETURN_NOTE_MAX) warnings.push(`the note was cut to ${RETURN_NOTE_MAX} characters: ${fullNote.length - RETURN_NOTE_MAX} characters at the end of your note were dropped`);
  const body: Rec = {
    partId, partReturnPartType: 'PartReturn', returnType: type === 'Core' ? 'CoreReturn' : 'PartReturn',
    quantity, amountCents: amount, status: status ?? 'NotReady',
    note: fullNote.slice(0, RETURN_NOTE_MAX).replace(/[\uD800-\uDBFF]$/, ''),
  };
  for (const [k, v] of Object.entries({ reason, referenceId, vendorInvoiceNumber })) if (typeof v === 'string' && v.trim()) body[k] = v;

  const write = await call(route('POST /part_return'), { body, returnChecked: true });
  if ('error' in write) return write.error;
  return ok({
    executed: true,
    from: { orderId, partId, name: line.name, partNumber: line.partNumber, vendorId: vendorId ?? null, purchaseOrderPartId: purchaseOrderPartId ?? null },
    vendor: context.vendor, purchaseOrder: context.po, vendorOrder: context.vendorOrder,
    route: write.raw.route, request: write.raw.request, body,
    ...(warnings.length ? { warning: warnings.join('. ') } : {}),
    ...(write.raw.scopeWarning ? { scopeWarning: write.raw.scopeWarning } : {}),
    data: write.data ?? null,
  });
}

export const definitions: Tool[] = [
  {
    name: 'receive_purchase_order',
    description:
      'Receive parts and tires on a purchase order, as the Shopmonkey app does when the parts person saves received quantities. ' +
      'Reads the PO, sets receivedQuantity (the total now received, not the change) on the named lines only, and saves the PO form back ' +
      'with every other value as read; the status follows the app: everything received is Fulfilled, otherwise Received. Refuses unknown ' +
      'or cancelled lines, more than ordered, lowering a received quantity, cancelled POs, unplaced provider drafts and a partial receive on a ' +
      'draft (the app receives a draft only in full). Lines linked to inventory raise stock and can move its cost (Shopmonkey since Sept 2026): ' +
      'the tool reads each linked inventory record before and after and verified is false unless the quantity rose by exactly what was received ' +
      '(a stock read that fails does not stop the receive; it leaves verified false). ' +
      'Receive only with evidence (delivery mail, receipt, photo). ' +
      'dryRun: true returns the exact body and the PO updatedDate and sends nothing. The save writes the whole PO, so a change made in the app ' +
      'between the read and the write would be overwritten: pass expectedUpdatedDate (from the dry run or a read) to refuse when the PO changed. ' +
      'Changes live data: Shopmonkey GET then PUT /v3/purchase_order/:id (web-app route).',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'Purchase order id (not the PO number)' },
        lines: {
          type: 'array', minItems: 1, maxItems: 200, description: 'Lines to receive, from get_purchase_order (parts[].id or tires[].id)',
          items: {
            type: 'object', additionalProperties: false, required: ['lineId', 'receivedQuantity'],
            properties: {
              lineId: { type: 'string' },
              receivedQuantity: { type: 'number', minimum: 0, description: 'Total received on this line; equal to the ordered quantity for a full receive' },
            },
          },
        },
        invoiceNumber: { type: 'string', maxLength: 21, description: "Vendor's invoice number, recorded with the receive" },
        dryRun: { type: 'boolean', description: 'true: return the request it would send, send nothing' },
        expectedUpdatedDate: { type: 'string', description: 'The PO updatedDate from a dry run or read: the receive is refused if the PO changed since' },
      },
      required: ['id', 'lines'],
      additionalProperties: false,
    },
  },
  {
    name: 'create_part_return',
    description:
      'Start a part or core return from a part line on a work order, as the order screen\'s Part Return and Core Return buttons do. ' +
      'Reads the line first: the quantity cannot exceed it, the line must have a vendor or a PO (Shopmonkey takes the return\'s vendor ' +
      'from the line), and a line holds one return at a time, as on the order screen. A part return is worth the line cost times the quantity unless amountCents is given; a core return needs amountCents. ' +
      'The return\'s note starts with the vendor, the PO and vendor order number, the credit in USD and the invoice (Shopmonkey\'s return has no vendor field, and a line with only a PO link leaves it empty); your note follows. ' +
      'Starts NotReady (or Ready); move it to Returned and Refunded with update_part_return, remove it with delete_part_return. ' +
      'Changes live data: Shopmonkey GET /v3/order/:orderId/part, POST /v3/part_return/search, GET /v3/purchase_order_part/:id and GET /v3/purchase_order/:id (or GET /v3/vendor/:id), then POST /v3/part_return (web-app route).',
    inputSchema: {
      type: 'object',
      properties: {
        orderId: { type: 'string', description: 'Work order id' },
        partId: { type: 'string', description: 'The part line id on that order (list_order_parts)' },
        type: { type: 'string', enum: ['Part', 'Core'], description: 'Part: the part goes back; Core: the old core goes back for its deposit' },
        quantity: { type: 'integer', minimum: 1 },
        amountCents: { type: 'integer', minimum: 0, description: 'Credit expected, in cents. Required for a core return' },
        reason: { type: 'string', enum: RETURN_REASON, description: 'Part returns only' },
        referenceId: { type: 'string', description: 'RA or core tag number' },
        vendorInvoiceNumber: { type: 'string', description: 'The vendor invoice the part was bought on' },
        note: { type: 'string' },
        status: { type: 'string', enum: ['NotReady', 'Ready'], description: 'Default NotReady; Ready when it is boxed for pickup' },
      },
      required: ['orderId', 'partId', 'type', 'quantity'],
      additionalProperties: false,
    },
  },
];

export const handlers: ToolHandlerMap = {
  receive_purchase_order: receivePurchaseOrder,
  create_part_return: createPartReturn,
};
