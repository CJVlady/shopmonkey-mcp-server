import { createHash } from 'node:crypto';
import type { Order } from '../types/shopmonkey.js';
import { id, instant, requireEvidence } from './read-page.js';

// Return only routing and revision fields. Service lines can change independently
// and must be rechecked on their own before a decision.
export function activeBoard(orders: Order[], location: string, scanned: number, truncated: boolean) {
  const rows: Array<[string, string, string, string | null, string]> = [];
  const byStage: Record<string, number> = Object.create(null);
  const byType: Record<string, number> = Object.create(null);
  const seen = new Set<string>();
  let companyId: string | null = null;
  let unmapped = 0;
  for (const o of orders) {
    const key = id(o.id);
    requireEvidence(!seen.has(key), 'repeated board order');
    seen.add(key);
    companyId ??= id(o.companyId);
    requireEvidence(o.companyId === companyId && id(o.locationId) === location,
      'unexpected board company or branch');
    requireEvidence(o.archived === false && o.deleted === false && !o.deletedDate,
      'uncertain board lifecycle');
    const number = typeof o.number === 'number' && Number.isSafeInteger(o.number)
      ? String(o.number) : id(o.number);
    const status = id(o.status);
    const revision = id(o.updatedDate);
    instant(revision);
    const stage = o.workflowStatusId == null ? null : id(o.workflowStatusId);
    if (stage === null) unmapped++;
    else byStage[stage] = (byStage[stage] ?? 0) + 1;
    byType[status] = (byType[status] ?? 0) + 1;
    rows.push([key, number, status, stage, revision]);
  }
  rows.sort((a, b) => a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0);
  const scope = { companyId, locationId: location, archived: false, deleted: false };
  const digest = truncated ? null : createHash('sha256')
    .update(JSON.stringify([scope, rows])).digest('hex');
  return {
    scope, scannedOrders: scanned, truncated, observed: rows.length, byType, byStage, unmapped,
    orderRevisionSha256: digest,
    fields: ['id', 'number', 'status', 'workflowStatusId', 'updatedDate'],
    rows,
  };
}
