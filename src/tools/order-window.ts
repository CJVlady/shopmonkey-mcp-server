import { getDefaultLocationId, shopmonkeyRequestWithMeta } from '../client.js';
import type { Order } from '../types/shopmonkey.js';
import { id, pageTotal, positiveInteger, requireEvidence } from './read-page.js';

const PAGE = 100;
const MAX_CALLS = 101;
const FIELDS = new Set(['status', 'customerId', 'locationId', 'number', 'archived', 'workflowStatusId', 'limit', 'skip']);
const SCAN_LIMIT = 'Order search incomplete: scan limit reached. Verify the native export.';

// An explicit null means unassigned. Missing or malformed IDs cannot establish a non-match.
function matchesLink(value: unknown, target: string): boolean {
  return value !== null && id(value) === target;
}

function orderNumber(value: unknown): string {
  if (typeof value === 'string') return id(value);
  requireEvidence(typeof value === 'number' && Number.isSafeInteger(value), 'missing or invalid order number');
  return String(value);
}

// The native endpoint can silently ignore status/customer hints. Advance by
// raw row count. Apply caller pagination only to matching, distinct records.
// A bounded report can flag truncation. A plain list must fail on uncertainty.
export async function orderWindow(args: Record<string, unknown>, report = false) {
  requireEvidence(Object.keys(args).every(k => FIELDS.has(k)), 'unsupported order filter');
  const limit = positiveInteger(args.limit === undefined ? 25 : args.limit, 1);
  const skip = positiveInteger(args.skip === undefined ? 0 : args.skip, 0);
  requireEvidence(limit <= PAGE && Number.isSafeInteger(skip + limit), 'invalid order page');
  const site = args.locationId === undefined ? getDefaultLocationId() : args.locationId;
  const location = site === undefined ? undefined : id(site);
  const status = args.status === undefined ? undefined : id(args.status);
  requireEvidence(!status || ['Estimate', 'RepairOrder', 'Invoice'].includes(status), 'invalid document type');
  const customer = args.customerId === undefined ? undefined : id(args.customerId);
  const column = args.workflowStatusId === undefined ? undefined : id(args.workflowStatusId);
  const number = args.number === undefined ? undefined : id(args.number);
  const archive = args.archived;
  requireEvidence(archive === undefined || typeof archive === 'boolean', 'invalid archive state');
  const filtered = report || Boolean(status || customer || column || number || archive !== undefined);
  const params: Record<string,string> = {};
  if (location) params.locationId = location;
  if (status) params.status = status;
  if (customer) params.customerId = customer;
  if (!filtered) {
    params.limit = String(limit);
    params.skip = String(skip);
  }
  let offset = filtered ? 0 : skip;
  const byId = (a: Order, b: Order) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  const window = (truncated: boolean) => ({
    rows: report || !filtered ? rows.sort(byId) : rows.sort(byId).slice(skip, skip + limit),
    scannedOrders: seen.size,
    truncated,
  });
  let company: string | undefined;
  let total: number | undefined;
  let promised = false;
  const rows: Order[] = [];
  const seen = new Set<string>();
  for (let calls = 0; calls < MAX_CALLS; calls++) {
    if (filtered) {
      params.skip = String(offset);
      params.limit = String(PAGE);
    }
    const { data, meta } = await shopmonkeyRequestWithMeta<Order[]>('GET', '/order', undefined, params);
    requireEvidence(Array.isArray(data) && data.length <= (filtered ? PAGE : limit), 'invalid order page');
    requireEvidence(!promised || data.length > 0, 'premature end of order list');
    total = pageTotal(meta, offset, data.length, total);
    const next = offset + data.length;
    requireEvidence(total === undefined || (next <= total && (data.length > 0 || next === total))
      || (!filtered && !data.length && offset > total), 'order count changed');
    // Avoid issuing dozens of calls if even full-size pages cannot finish this scan.
    if (filtered && !report && total !== undefined && total - next > (MAX_CALLS - calls - 1) * PAGE) {
      throw new Error(SCAN_LIMIT);
    }
    for (const row of data) {
      const key = id(row?.id);
      requireEvidence(row.limitedView === undefined || row.limitedView === false, 'limited order view');
      requireEvidence(!seen.has(key), 'repeated order or page');
      seen.add(key);
      if (row.companyId !== undefined || filtered) {
        const tenant = id(row.companyId);
        company ??= tenant;
        requireEvidence(company === tenant, 'mixed companies');
      }
      if (location || filtered) id(row.locationId);
      if (!filtered && location) requireEvidence(row.locationId === location, 'unexpected branch');
    }
    for (const row of data) {
      if (location && row.locationId !== location) continue;
      if (status && id(row.status) !== status) continue;
      if (customer && !matchesLink(row.customerId, customer)) continue;
      if (column && !matchesLink(row.workflowStatusId, column)) continue;
      if (number && orderNumber(row.number) !== number) continue;
      if (archive !== undefined) {
        requireEvidence(typeof row.archived === 'boolean' && typeof row.deleted === 'boolean',
          'unknown order lifecycle');
        if (row.archived !== archive || row.deleted || row.deletedDate) continue;
      }
      rows.push(row);
    }
    // Row order can change across provider pages. Keep the smallest matching
    // IDs of the entire scan, never a prefix from just the first few pages.
    if (!report && filtered && rows.length > skip + limit) {
      rows.sort(byId);
      rows.length = skip + limit;
    }
    if (!filtered || !data.length || (meta?.hasMore === false && (meta.total ?? meta.totalCount) === next)) {
      return window(false);
    }
    promised = meta?.hasMore === true;
    offset = next;
  }
  if (report) return window(true);
  throw new Error(SCAN_LIMIT);
}
