import { createHash, createHmac, randomBytes, randomUUID } from 'node:crypto';
import { CLIENT_CAPABILITIES_META_KEY, PROTOCOL_VERSION_META_KEY, createRequestStateCodec, inputRequired, inputResponse } from '@modelcontextprotocol/server';
import type { RequestStateCodec } from '@modelcontextprotocol/server';
import type { CallToolResult, InputRequiredResult, ServerContext } from '@modelcontextprotocol/server';
import { currentCaller, consumeApprovalNonce, journalStatus } from './journal.js';

// Owner approval for risky writes. The actions that need the owner's yes (deletions, payments and refunds, customer
// messages, appointments, webhooks, user and role changes, web-app writes) are refused unless the call says
// confirm: true. That flag is set by the model. When the client can show the owner a form (a 2026-07-28 request that
// declares elicitation: Claude in chat, Claude Code), the flag no longer counts: the server shows the exact action in
// an Approve / Reject form and runs it only on the owner's approve. Clients that cannot show a form (2025-era
// connections, scheduled runs, ChatGPT today) keep the confirm flag.

const APPROVAL_META = 'nwm.shopmonkey/approvalRequired';
const KEY = 'approval';
// Each value is cut to MAX_VALUE so every argument shows; an action whose form would still exceed MAX_FORM is refused.
const MAX_VALUE = 240;
const MAX_FORM = 3000;

/** The refusal every confirm gate answers with; the dispatcher turns it into a form when the client can show one. */
export function approvalRequired(text: string): { content: Array<{ type: 'text'; text: string }>; isError: true; _meta: Record<string, unknown> } {
  return { content: [{ type: 'text', text: `Error: ${text}` }], isError: true, _meta: { [APPROVAL_META]: true } };
}

export function isApprovalRefusal(result: unknown): boolean {
  const meta = (result as { _meta?: Record<string, unknown> } | null)?._meta;
  return Boolean(meta && meta[APPROVAL_META] === true);
}

/** True when this request can carry a form to the owner: a 2026-07-28 request whose client declared elicitation. */
export function formsAvailable(ctx: ServerContext | undefined): boolean {
  const envelope = ctx?.mcpReq.envelope as Record<string, unknown> | undefined;
  if (typeof envelope?.[PROTOCOL_VERSION_META_KEY] !== 'string' || (envelope[PROTOCOL_VERSION_META_KEY] as string) < '2026-07-28') return false;
  const caps = envelope[CLIENT_CAPABILITIES_META_KEY] as { elicitation?: { form?: unknown; url?: unknown } } | undefined;
  const e = caps?.elicitation;
  // An empty elicitation object declares form mode; an object that lists only url mode does not.
  return e !== undefined && e !== null && (e.form !== undefined || e.url === undefined);
}

export interface ApprovalState { t: string; h: string; n: string }

let codec: RequestStateCodec<ApprovalState> | null = null;

/**
 * The signing key survives restarts (derived from the OAuth signing secret) only while used approvals are remembered
 * on the volume; with an in-memory journal a restart would forget them, so each process gets its own key and an
 * approval cannot outlive the process that recorded its use.
 */
export function approvalCodec(): RequestStateCodec<ApprovalState> {
  if (codec) return codec;
  const secret = process.env.OAUTH_SIGNING_SECRET;
  const durable = journalStatus().durable;
  const key = secret && Buffer.byteLength(secret, 'utf8') >= 32 && durable
    ? createHmac('sha256', secret).update('shopmonkey-mcp approval state v1').digest()
    : randomBytes(32);
  codec = createRequestStateCodec<ApprovalState>({
    key,
    ttlSeconds: 600,
    // The approval belongs to the signed-in account and the registered client (its signed id, not its chosen name).
    bind: () => { const c = currentCaller(); return `${c?.subject ?? ''}\0${c?.clientId ?? ''}`; },
  });
  return codec;
}

/** Test hook: the next approval uses a new codec (after the journal or the secret changed). */
export function resetApprovalCodec(): void {
  codec = null;
}

/** The call an approval is for: the tool and its arguments without confirm, as a SHA-256. */
export function argsHash(tool: string, input: Record<string, unknown>): string {
  const canonical = (v: unknown): unknown => Array.isArray(v) ? v.map(canonical)
    : v && typeof v === 'object' ? Object.fromEntries(Object.keys(v as object).sort().map(k => [k, canonical((v as Record<string, unknown>)[k])])) : v;
  const { confirm: _ignored, ...rest } = input;
  return createHash('sha256').update(tool).update('\0').update(JSON.stringify(canonical(rest))).digest('hex');
}

// What identifies the action and what it costs come first, so no long argument can push them out of sight.
const rank = (key: string): number =>
  /(^|\.)(routeId|method|path)$/.test(key) ? 0 : /(^|\.)(id|[A-Za-z]+Id)$/.test(key) ? 1 : /Cents$/.test(key) ? 2 : /(^|\.)(url|email|phone|to)$/i.test(key) ? 3 : 4;

/** Flattens pathParams, query and body one level, so their fields are ranked and shown like arguments. */
function fields(input: Record<string, unknown>): Array<[string, unknown]> {
  const out: Array<[string, unknown]> = [];
  for (const [k, v] of Object.entries(input)) {
    if (k === 'confirm') continue;
    if ((k === 'pathParams' || k === 'query' || k === 'body') && v && typeof v === 'object' && !Array.isArray(v)) {
      for (const [kk, vv] of Object.entries(v as Record<string, unknown>)) out.push([`${k}.${kk}`, vv]);
    } else out.push([k, v]);
  }
  return out;
}

/**
 * What the owner reads: the tool, the reason, then every argument, identifying and money fields first. Keys and values
 * are JSON (quoted, line breaks escaped), so text inside an argument cannot pose as a line of the form; each value is
 * cut to MAX_VALUE characters. Null when the form would still be too long: such an action is refused, not shown in part.
 */
export function approvalMessage(title: string, input: Record<string, unknown>, refusal: string): string | null {
  const lines = fields(input)
    .map((f, i) => ({ f, i }))
    .sort((a, b) => rank(a.f[0]) - rank(b.f[0]) || a.i - b.i)
    .map(({ f: [k, v] }) => {
      const json = JSON.stringify(v) ?? 'null';
      const value = json.length > MAX_VALUE ? `${json.slice(0, MAX_VALUE)}… (${json.length - MAX_VALUE} more characters)` : json;
      const usd = /Cents$/.test(k) && typeof v === 'number' ? ` (USD ${(v / 100).toFixed(2)})` : '';
      const key = /^[A-Za-z0-9_.-]{1,64}$/.test(k) ? k : JSON.stringify(k).slice(0, 66);
      return `${key}: ${value}${usd}`;
    });
  const why = refusal.replace(/^Error: /, '').replace(/ ?Confirm with the owner, then repeat the call with confirm: true\.?/, '').trim();
  const text = `Approve this Shopmonkey action? ${title}.${why ? ` ${why}` : ''}\n\n${lines.join('\n')}`;
  return text.length > MAX_FORM ? null : text;
}

/** The form, or null when the action is too large to show in full. */
export async function approvalForm(tool: string, title: string, input: Record<string, unknown>, refusal: string, ctx: ServerContext): Promise<InputRequiredResult | null> {
  const message = approvalMessage(title, input, refusal);
  if (message === null) return null;
  return inputRequired({
    inputRequests: {
      [KEY]: inputRequired.elicit({
        message,
        requestedSchema: {
          type: 'object',
          properties: { decision: { type: 'string', title: 'Decision', enum: ['approve', 'reject'], description: 'approve runs it once; reject sends nothing' } },
          required: ['decision'],
        },
      }),
    },
    requestState: await approvalCodec().mint({ t: tool, h: argsHash(tool, input), n: randomUUID() }, ctx),
  });
}

export type ApprovalAnswer = { ok: true } | { ok: false; text: string };

/** Checks a retried call against the approval the server asked for. */
export function checkApproval(tool: string, input: Record<string, unknown>, state: ApprovalState, ctx: ServerContext): ApprovalAnswer {
  if (state.t !== tool || state.h !== argsHash(tool, input)) {
    return { ok: false, text: 'Error: this approval was given for a different action; nothing was sent. Call the tool again to ask the owner.' };
  }
  const view = inputResponse(ctx.mcpReq.inputResponses, KEY);
  if (view.kind !== 'elicit' || view.action !== 'accept' || view.content?.decision !== 'approve') {
    return { ok: false, text: 'The owner did not approve this action; nothing was sent to Shopmonkey.' };
  }
  if (!consumeApprovalNonce(state.n)) {
    return { ok: false, text: 'Error: this approval was already used; nothing was sent. Call the tool again to ask the owner.' };
  }
  return { ok: true };
}
