import { getDefaultLocationId, shopmonkeyRequestWithMeta } from '../client.js';
import { id, positiveInteger, pageTotal, requireEvidence, instant } from './read-page.js';
import type { TimeclockEntry } from '../types/shopmonkey.js';

// /timesheet/search documents locationIds, orderBy.number and where.technicianId.in.
// It does not document a clockIn predicate. A short page can be a provider cap.
const PAGE_SIZE = 100;
const MAX_ROWS = 5000;
const MAX_CALLS = 100;

export async function listTimeWindow(args: Record<string, unknown>): Promise<TimeclockEntry[]> {
  const allowed = new Set(['locationId','userId','startDate','endDate','limit','skip']);
  requireEvidence(Object.keys(args).every(k => allowed.has(k)), 'unsupported time filter');
  const location = args.locationId === undefined ? getDefaultLocationId() : args.locationId;
  const branch = location === undefined ? undefined : id(location);
  const tech = args.userId === undefined ? undefined : id(args.userId);
  const start = args.startDate === undefined ? -Infinity : instant(args.startDate, 'start');
  const end = args.endDate === undefined ? Infinity : instant(args.endDate, 'end');
  requireEvidence(start < end, 'start must precede end');
  const limit = positiveInteger(args.limit === undefined ? 25 : args.limit, 1);
  const skip = positiveInteger(args.skip === undefined ? 0 : args.skip, 0);
  requireEvidence(Number.isSafeInteger(skip + limit), 'pagination overflow');
  // Branch-only inventory reads keep provider offsets. Rescanning all history on
  // every such page would turn a linear reconciliation into a quadratic one.
  const scoped = Boolean(tech || args.startDate !== undefined || args.endDate !== undefined);
  const request = {
    ...(branch ? { locationIds: [branch] } : {}),
    where: tech ? { technicianId: { in: [tech] } } : {},
    orderBy: { number: 'asc' },
  };
  const now = Date.now();
  const matches: Array<{ row: TimeclockEntry; from: number }> = [];
  const seen = new Set<string>();
  let offset = scoped ? 0 : skip;
  let company: string | undefined;
  let total: number | undefined;
  let promisedMore = false;
  let earliest = Infinity;
  let latest = -Infinity;

  for (let calls = 0; ; calls++) {
    requireEvidence(calls < MAX_CALLS, 'page limit reached before end');
    const take = scoped ? (offset === MAX_ROWS ? 1 : PAGE_SIZE) : limit;
    const { data, meta } = await shopmonkeyRequestWithMeta<TimeclockEntry[]>('POST', '/timesheet/search',
      { ...request, skip: offset, limit: take });
    requireEvidence(Array.isArray(data) && data.length <= take, 'invalid provider page');
    requireEvidence(!promisedMore || data.length > 0, 'premature empty page');
    total = pageTotal(meta, offset, data.length, total);
    const next = offset + data.length;
    requireEvidence(total === undefined || (next <= total && (data.length || next === total))
      || (!scoped && !data.length && skip > total), 'provider total conflicts with rows');
    requireEvidence(!scoped || (next <= MAX_ROWS && (total === undefined || total <= MAX_ROWS)),
      'record limit reached before end');
    for (const row of data) {
      const key = id(row?.id);
      requireEvidence(!seen.has(key), 'repeated event ID or repeated page');
      seen.add(key);
      const account = id(row.companyId);
      company ??= account;
      requireEvidence(company === account, 'mixed companies');
      const site = id(row.locationId);
      if (branch && site !== branch) {
        requireEvidence(scoped, 'unexpected branch on native time page');
        continue;
      }
      const technician = id(row.technicianId);
      if (tech && technician !== tech) continue;
      requireEvidence(row.limitedView === undefined || row.limitedView === false, 'limited view of clock event');
      requireEvidence((row.deleted === undefined || row.deleted === false) && !row.deletedDate, 'deleted event');
      const from = instant(row.clockIn);
      const open = row.clockOut === null || row.clockOut === undefined;
      requireEvidence(row.inProgress === open, 'ambiguous open or closed event');
      const to = open ? now : instant(row.clockOut);
      requireEvidence(to > from, 'nonpositive interval');
      earliest = Math.min(earliest, from);
      latest = Math.max(latest, to);
      if (from < end && to > start) matches.push({ row, from });
    }
    // With no filters retain native page boundaries. Otherwise only slice after
    // a complete scan. Open events are returned unchanged, without a fake clock-out.
    if (!scoped) return matches.map(item => item.row);
    if (!data.length || (meta?.hasMore === false && (meta.total === next || meta.totalCount === next))) break;
    offset = next;
    promisedMore = meta?.hasMore === true;
  }
  // Check the requested interval against relevant events before slicing. A gap
  // between events is different from a date outside the available history.
  if (!matches.length && ((Number.isFinite(start) && latest <= start)
      || (Number.isFinite(end) && earliest >= end))) {
    const evidence = !Number.isFinite(earliest) ? 'no events for the requested scope'
      : latest <= start ? 'most recent event end ' + new Date(latest).toISOString()
      : 'earliest event start ' + new Date(earliest).toISOString();
    throw new Error('Time clock coverage unverified: ' + evidence +
      '. No records establish the requested window. Do not infer zero hours.');
  }
  matches.sort((a, b) => a.from - b.from || (a.row.id < b.row.id ? -1 : a.row.id > b.row.id ? 1 : 0));
  return matches.slice(skip, skip + limit).map(item => item.row);
}
