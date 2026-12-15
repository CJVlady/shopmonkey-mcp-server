import type { Tool, ToolHandlerMap, ToolResponse } from '../types/tools.js';
import { readJournal, journalStatus, type Outcome } from '../journal.js';

// get_write_journal answers from the server's own journal: it never calls Shopmonkey.

const OUTCOMES: Outcome[] = ['written', 'no_write', 'refused', 'upstream_error', 'uncertain', 'partial', 'exception', 'approval_requested'];
const fail = (text: string): ToolResponse => ({ content: [{ type: 'text', text: `Error: ${text}` }], isError: true });
const ID = /^[A-Za-z0-9_-]{1,128}$/;
const CT = new Intl.DateTimeFormat('en-US', { timeZone: 'America/Chicago', dateStyle: 'medium', timeStyle: 'short' });

/** The UTC offset of Chicago on a calendar day, e.g. "-06:00" in December and "-05:00" in July. */
function chicagoOffset(day: string): string {
  const name = new Intl.DateTimeFormat('en-US', { timeZone: 'America/Chicago', timeZoneName: 'shortOffset' })
    .formatToParts(new Date(`${day}T12:00:00Z`)).find(p => p.type === 'timeZoneName')?.value ?? 'GMT-6';
  const m = /GMT([+-])(\d{1,2})(?::(\d{2}))?/.exec(name);
  return m ? `${m[1]}${m[2].padStart(2, '0')}:${m[3] ?? '00'}` : '-06:00';
}

/** A bare date is a whole day in Chicago: since = its first moment, until = its last. */
function instant(v: unknown, name: string, end: boolean): string | null | ToolResponse {
  if (v === undefined) return null;
  if (typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v)) {
    return new Date(`${v}T${end ? '23:59:59.999' : '00:00:00.000'}${chicagoOffset(v)}`).toISOString();
  }
  if (typeof v !== 'string' || Number.isNaN(Date.parse(v))) return fail(`${name} must be a date (a whole day in CT) or a date-time, e.g. 2026-12-14 or 2026-12-14T15:00:00-06:00`);
  return new Date(v).toISOString();
}

export const definitions: Tool[] = [
  {
    name: 'get_write_journal',
    description: 'What agents changed in Shopmonkey through this server: one row per call of a tool that can write (dry runs and '
      + 'refusals included), newest first, with the time (UTC and CT), the tool, the signed-in account and client, dryRun and confirm, '
      + 'the outcome (written, no_write, refused, upstream_error, partial, exception, and uncertain: a write with no answer or a 5xx may have '
      + 'been applied, read the record before retrying), verified when the tool reports it, the record IDs among its arguments, each '
      + 'Shopmonkey write it made and any failed call (method, route, path with IDs only, status, code), and how a gated action was allowed '
      + '(approval: form when the owner approved it in the server\'s form, declined, or confirm_flag when the caller set confirm: true; '
      + 'approval_requested is the round that showed the owner the form; confirm is what the caller sent, which a form-capable client\'s '
      + 'approval replaces). No argument values, bodies or '
      + 'results are kept. Kept 400 days on the server volume. Answers from the server alone, without calling Shopmonkey.',
    inputSchema: {
      type: 'object',
      properties: {
        since: { type: 'string', description: 'From this date (a whole day in CT) or date-time, inclusive' },
        until: { type: 'string', description: 'Up to this date (a whole day in CT) or date-time, inclusive' },
        tool: { type: 'string', description: 'Only this tool, e.g. receive_purchase_order' },
        recordId: { type: 'string', description: 'Only calls that named or wrote this record ID (order, PO, line, customer...)' },
        outcome: { type: 'string', enum: OUTCOMES },
        limit: { type: 'integer', minimum: 1, maximum: 200, description: 'Rows to return, default 50' },
      },
      additionalProperties: false,
    },
  },
];

export const handlers: ToolHandlerMap = {
  get_write_journal: async (args) => {
    const since = instant(args.since, 'since', false);
    const until = instant(args.until, 'until', true);
    if (since && typeof since === 'object') return since;
    if (until && typeof until === 'object') return until;
    if (args.tool !== undefined && (typeof args.tool !== 'string' || !/^[a-z0-9_]{1,64}$/.test(args.tool))) return fail('tool must be a tool name');
    if (args.recordId !== undefined && (typeof args.recordId !== 'string' || !ID.test(args.recordId))) return fail('recordId must be one record ID');
    if (args.outcome !== undefined && !OUTCOMES.includes(args.outcome as Outcome)) return fail(`outcome must be one of: ${OUTCOMES.join(', ')}`);
    const { rows, matched } = readJournal({
      since: (since as string | null) ?? undefined, until: (until as string | null) ?? undefined,
      tool: args.tool as string | undefined, recordId: args.recordId as string | undefined, outcome: args.outcome as Outcome | undefined,
      limit: typeof args.limit === 'number' ? args.limit : undefined,
    });
    const status = journalStatus();
    return { content: [{ type: 'text', text: JSON.stringify({
      journal: { durable: status.durable, rows: status.rows, retentionDays: status.retentionDays },
      matched, returned: rows.length,
      rows: rows.map(r => ({ ...r, atCT: `${CT.format(new Date(r.at))} CT` })),
    }, null, 2) }] };
  },
};
