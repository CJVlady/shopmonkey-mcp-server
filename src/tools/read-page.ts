import type { ResponseMeta } from '../types/shopmonkey.js';

export function requireEvidence(ok: unknown, detail: string): asserts ok {
  if (!ok) throw new Error('Provider read incomplete: ' + detail);
}

export function id(value: unknown): string {
  requireEvidence(typeof value === 'string' && value.length > 0 && value === value.trim(), 'missing or invalid ID');
  return value;
}

export function positiveInteger(value: unknown, min: number): number {
  requireEvidence(typeof value === 'number' && Number.isSafeInteger(value) && value >= min, 'invalid pagination');
  return value;
}

export function failedPage(meta: Record<string,unknown>): boolean {
  return ['truncated', 'partial', 'incomplete', 'limitedView', 'isError', 'failed',
    'timedOut', 'rateLimited', 'throttled'].some(key => key in meta && meta[key] !== false)
    || ['success', 'ok'].some(key => key in meta && meta[key] !== true)
    || ['statusCode','httpStatus'].some(key => key in meta && meta[key] !== 200)
    || Boolean(meta.error || (Array.isArray(meta.errors) ? meta.errors.length : meta.errors));
}

export function pageTotal(meta: ResponseMeta | undefined, skip: number, size: number, total?: number): number | undefined {
  if (meta === undefined) return total;
  requireEvidence(meta && typeof meta === 'object' && !Array.isArray(meta), 'invalid page metadata');
  requireEvidence(!failedPage(meta), 'failed or incomplete page');
  requireEvidence(meta.limit === undefined || positiveInteger(meta.limit, 1) >= size, 'bad page limit');
  requireEvidence(meta.has_more === undefined || meta.has_more === meta.hasMore, 'unknown or conflicting page flag');
  requireEvidence(!(meta.nextCursor || meta.nextPage || meta.next) || meta.hasMore === true, 'unhandled continuation');
  for (const offset of [meta.skip, meta.offset]) {
    requireEvidence(offset === undefined || offset === skip, 'unexpected provider offset');
  }
  for (const count of [meta.total, meta.totalCount]) {
    if (count === undefined) continue;
    const n = positiveInteger(count, 0);
    requireEvidence(total === undefined || n === total, 'provider total changed');
    total = n;
  }
  requireEvidence(!size || total === undefined || skip + size <= total, 'rows exceed declared total');
  if (meta.hasMore !== undefined) {
    requireEvidence(typeof meta.hasMore === 'boolean', 'invalid hasMore');
    requireEvidence(!meta.hasMore || size > 0, 'empty page advertises more rows');
    requireEvidence(total === undefined || meta.hasMore === (skip + size < total), 'conflicting pagination metadata');
    if (!meta.hasMore) total ??= skip + size;
  }
  return total;
}

export function instant(value: unknown, edge?: 'start' | 'end'): number {
  requireEvidence(typeof value === 'string', 'missing date or timestamp');
  const day = value.slice(0, 10);
  const midnight = Date.parse(day + 'T00:00:00Z');
  requireEvidence(/^\d{4}-\d{2}-\d{2}$/.test(day) && Number.isFinite(midnight)
    && new Date(midnight).toISOString().slice(0, 10) === day, 'invalid calendar date');
  if (edge && value === day) return midnight + (edge === 'end' ? 86_400_000 : 0);
  const time = value.slice(10);
  requireEvidence(/^T(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d{1,3})?)?(?:Z|[+-](?:0\d|1[0-3]):[0-5]\d|[+-]14:00)$/.test(time)
    && !time.endsWith('-00:00'), 'use a timestamp with a known UTC offset and millisecond precision');
  const ms = Date.parse(value);
  requireEvidence(Number.isFinite(ms), 'invalid timestamp');
  return ms;
}
