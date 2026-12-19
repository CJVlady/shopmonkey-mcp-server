// Fail-closed filters for Shopmonkey's `where`.
//
// Shopmonkey documents `where` only as "an object to use for filtering" (shopmonkey.dev). Probed live on 2026-12-19
// against POST /vehicle/search (4,557 vehicles): it takes Prisma-style filters, and it silently DROPS what it does not
// know, so a wrong filter returns every record:
//   applied:  scalar equality, null, equals, not, in, notIn, lt, lte, gt, gte, contains, startsWith, endsWith,
//             mode: "insensitive" (case-insensitive contains/startsWith/endsWith/equals), AND, OR, NOT
//   dropped:  unknown operators (like, regex) and misspelled or unknown field names (mkae)
//   500:      POST /part_return/search with `status` as a bare value or {"equals": ...}; only {"in": [...]} works
// So a `where` is checked before it is sent (operators from the list above only), and the rows that come back are
// checked against it: a field no row carries, or a row that misses the filter, means Shopmonkey did not apply it, and
// the answer is refused instead of passing every record off as a match.

type Rec = Record<string, unknown>;
const isRec = (v: unknown): v is Rec => v !== null && typeof v === 'object' && !Array.isArray(v);

export const WHERE_OPERATORS = ['equals', 'not', 'in', 'notIn', 'lt', 'lte', 'gt', 'gte', 'contains', 'startsWith', 'endsWith', 'mode'] as const;
const OPS = new Set<string>(WHERE_OPERATORS);
const LOGICAL = new Set(['AND', 'OR', 'NOT']);

/** Fields that answer 500 unless filtered with {"in": [...]} (seen live). */
const IN_ONLY: Record<string, string[]> = {
  'POST /part_return/search': ['status'],
};

const isScalar = (v: unknown) => v === null || ['string', 'number', 'boolean'].includes(typeof v);

/** Problems with a where clause, empty when it uses only filters Shopmonkey is known to apply. */
export function whereProblems(where: unknown, routeId?: string): string[] {
  const problems: string[] = [];
  const inOnly = new Set(routeId ? IN_ONLY[routeId] ?? [] : []);
  const walk = (node: unknown, at: string) => {
    if (!isRec(node)) { problems.push(`${at || 'where'} must be an object`); return; }
    for (const [key, value] of Object.entries(node)) {
      const path = at ? `${at}.${key}` : key;
      if (LOGICAL.has(key)) {
        const list = Array.isArray(value) ? value : [value];
        if (key !== 'NOT' && !Array.isArray(value)) problems.push(`${path} takes a list of conditions`);
        list.forEach((c, i) => walk(c, `${path}[${i}]`));
        continue;
      }
      if (inOnly.has(key) && !(isRec(value) && Object.keys(value).length === 1 && Array.isArray(value.in))) {
        problems.push(`${path}: this route answers 500 unless it is {"in": [...]}, e.g. {"${key}": {"in": ["Ready"]}}`);
        continue;
      }
      if (isScalar(value)) continue;
      if (Array.isArray(value)) { problems.push(`${path}: a list needs {"in": [...]}`); continue; }
      if (isRec(value)) {
        const keys = Object.keys(value);
        const unknown = keys.filter(k => !OPS.has(k));
        if (unknown.length) {
          problems.push(`${path}: ${unknown.map(k => `"${k}"`).join(', ')} is not a filter Shopmonkey applies (it drops unknown ones and returns every record); use ${WHERE_OPERATORS.join(', ')}, or AND / OR / NOT`);
          continue;
        }
        for (const op of keys) {
          const v = value[op];
          if (op === 'mode') { if (v !== 'insensitive' && v !== 'default') problems.push(`${path}.mode must be "insensitive" or "default"`); continue; }
          if ((op === 'in' || op === 'notIn') && !Array.isArray(v)) problems.push(`${path}.${op} takes a list`);
          else if (op === 'not' && !isScalar(v) && !isRec(v)) problems.push(`${path}.not takes a value or a filter`);
          else if (op !== 'in' && op !== 'notIn' && op !== 'not' && !isScalar(v)) problems.push(`${path}.${op} takes a single value`);
          else if (op === 'not' && isRec(v)) {
            const bad = Object.keys(v).filter(k => !OPS.has(k));
            if (bad.length) problems.push(`${path}.not: ${bad.join(', ')} is not a filter Shopmonkey applies`);
          }
        }
        if ('mode' in value && !['contains', 'startsWith', 'endsWith', 'equals'].some(k => k in value)) {
          problems.push(`${path}.mode goes with contains, startsWith, endsWith or equals`);
        }
        continue;
      }
      problems.push(`${path}: unsupported value`);
    }
  };
  walk(where, '');
  return problems;
}

const asTime = (v: unknown): number | null => {
  if (typeof v !== 'string' || !/^\d{4}-\d{2}-\d{2}/.test(v)) return null;
  const t = Date.parse(v);
  return Number.isFinite(t) ? t : null;
};

function compare(a: unknown, b: unknown): number | null {
  const ta = asTime(a), tb = asTime(b);
  if (ta !== null && tb !== null) return ta - tb;
  if (typeof a === 'number' && typeof b === 'number') return a - b;
  if (typeof a === 'string' && typeof b === 'string') return a < b ? -1 : a > b ? 1 : 0;
  return null;
}

function same(a: unknown, b: unknown, insensitive: boolean): boolean {
  if (insensitive && typeof a === 'string' && typeof b === 'string') return a.toLowerCase() === b.toLowerCase();
  if (a === b) return true;
  const ta = asTime(a), tb = asTime(b);
  return ta !== null && ta === tb;
}

/** true or false when a row can be judged against a field filter; undefined when it cannot (missing field, odd type). */
function fieldMatches(have: unknown, filter: unknown): boolean | undefined {
  if (!isRec(filter)) return same(have, filter, false);
  const ci = filter.mode === 'insensitive';
  const text = (v: unknown) => (typeof v === 'string' ? (ci ? v.toLowerCase() : v) : null);
  for (const [op, want] of Object.entries(filter)) {
    let ok: boolean | undefined;
    switch (op) {
      case 'mode': continue;
      case 'equals': ok = same(have, want, ci); break;
      case 'not': ok = isRec(want) ? (() => { const r = fieldMatches(have, want); return r === undefined ? undefined : !r; })() : !same(have, want, ci); break;
      case 'in': ok = Array.isArray(want) ? want.some(w => same(have, w, ci)) : undefined; break;
      case 'notIn': ok = Array.isArray(want) ? !want.some(w => same(have, w, ci)) : undefined; break;
      case 'lt': case 'lte': case 'gt': case 'gte': {
        if (have === null || have === undefined) { ok = false; break; }
        const c = compare(have, want);
        ok = c === null ? undefined : op === 'lt' ? c < 0 : op === 'lte' ? c <= 0 : op === 'gt' ? c > 0 : c >= 0;
        break;
      }
      case 'contains': case 'startsWith': case 'endsWith': {
        if (have === null || have === undefined) { ok = false; break; }
        const h = text(have), w = text(want);
        ok = h === null || w === null ? undefined : op === 'contains' ? h.includes(w) : op === 'startsWith' ? h.startsWith(w) : h.endsWith(w);
        break;
      }
      default: ok = undefined;
    }
    if (ok === false) return false;
    if (ok === undefined) return undefined;
  }
  return true;
}

/** Whether a row matches a where clause: true, false, or undefined when part of it cannot be judged from the row. */
export function rowMatches(row: Rec, where: Rec): boolean | undefined {
  let unsure = false;
  for (const [key, cond] of Object.entries(where)) {
    let r: boolean | undefined;
    if (key === 'AND') {
      const parts = (Array.isArray(cond) ? cond : [cond]).filter(isRec).map(c => rowMatches(row, c));
      r = parts.includes(false) ? false : parts.includes(undefined) ? undefined : true;
    } else if (key === 'OR') {
      const parts = (Array.isArray(cond) ? cond : [cond]).filter(isRec).map(c => rowMatches(row, c));
      r = parts.includes(true) ? true : parts.includes(undefined) ? undefined : false;
    } else if (key === 'NOT') {
      const parts = (Array.isArray(cond) ? cond : [cond]).filter(isRec).map(c => rowMatches(row, c));
      r = parts.includes(true) ? false : parts.includes(undefined) ? undefined : true;
    } else if (!Object.hasOwn(row, key)) {
      r = undefined;
    } else {
      r = fieldMatches(row[key], cond);
    }
    if (r === false) return false;
    if (r === undefined) unsure = true;
  }
  return unsure ? undefined : true;
}

/** Top-level field names a where clause filters on (inside AND / OR / NOT too). */
export function whereFields(where: unknown): string[] {
  const out = new Set<string>();
  const walk = (node: unknown) => {
    if (!isRec(node)) return;
    for (const [k, v] of Object.entries(node)) {
      if (LOGICAL.has(k)) (Array.isArray(v) ? v : [v]).forEach(walk);
      else out.add(k);
    }
  };
  walk(where);
  return [...out];
}

/**
 * Checks the rows Shopmonkey returned for a filtered read. Returns the reason to refuse the answer, or undefined.
 * A field that no returned row carries is one Shopmonkey does not know (it ignored it); a row that misses the filter
 * means the filter was not applied.
 */
export function filterIgnored(where: unknown, rows: unknown[]): string | undefined {
  if (!isRec(where) || !Object.keys(where).length) return undefined;
  const records = rows.filter(isRec);
  if (!records.length) return undefined;
  const absent = whereFields(where).filter(f => !records.some(r => Object.hasOwn(r, f)));
  if (absent.length) {
    return `no returned record has ${absent.map(f => `"${f}"`).join(', ')}, so Shopmonkey ignored that part of the filter and the ${records.length} rows are not filtered by it. Check the field name with get_api_route or a sample record.`;
  }
  const missed = records.filter(r => rowMatches(r, where) === false);
  if (missed.length) {
    return `${missed.length} of ${records.length} returned rows do not match the filter, so Shopmonkey did not apply it as written (for example id ${String(missed[0].id ?? '?')}).`;
  }
  return undefined;
}

/** The where clause of a request, from the body or the query string (where JSON or an object). */
export function whereOf(query: unknown, body: unknown): unknown {
  if (isRec(body) && body.where !== undefined) return body.where;
  if (isRec(query) && query.where !== undefined) {
    if (typeof query.where === 'string') { try { return JSON.parse(query.where); } catch { return query.where; } }
    return query.where;
  }
  return undefined;
}
