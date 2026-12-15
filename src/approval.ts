import { createHash, createHmac, randomBytes, randomUUID } from 'node:crypto';
import { CLIENT_CAPABILITIES_META_KEY, createRequestStateCodec, inputRequired, inputResponse } from '@modelcontextprotocol/server';
import type { CallToolResult, InputRequiredResult, ServerContext } from '@modelcontextprotocol/server';
import { currentCaller, consumeApprovalNonce } from './journal.js';

// Owner approval for risky writes. The actions that need the owner's yes (deletions, payments and refunds, customer
// messages, appointments, webhooks, user and role changes, web-app writes) are refused unless the call says
// confirm: true. That flag is set by the model. When the client can show the owner a form (a 2026-07-28 request that
// declares elicitation: Claude in chat, Claude Code), the flag no longer counts: the server shows the exact action in
// an Approve / Reject form and runs it only on the owner's approve. Clients that cannot show a form (2025-era
// connections, scheduled runs, ChatGPT today) keep the confirm flag.

const APPROVAL_META = 'nwm.shopmonkey/approvalRequired';
const KEY = 'approval';
const MAX_SUMMARY = 1500;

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
  const caps = (ctx?.mcpReq.envelope as Record<string, unknown> | undefined)?.[CLIENT_CAPABILITIES_META_KEY] as { elicitation?: { form?: unknown; url?: unknown } } | undefined;
  const e = caps?.elicitation;
  // An empty elicitation object declares form mode; an object that lists only url mode does not.
  return e !== undefined && e !== null && (e.form !== undefined || e.url === undefined);
}

// The signing key survives restarts (derived from the OAuth signing secret), so an approval given just before a
// redeploy still verifies; without that secret (stdio, tests) each process has its own key.
function codecKey(): Uint8Array {
  const secret = process.env.OAUTH_SIGNING_SECRET;
  if (secret && Buffer.byteLength(secret, 'utf8') >= 32) return createHmac('sha256', secret).update('shopmonkey-mcp approval state v1').digest();
  return randomBytes(32);
}

export interface ApprovalState { t: string; h: string; n: string }

export const approvalCodec = createRequestStateCodec<ApprovalState>({
  key: codecKey(),
  ttlSeconds: 600,
  // The approval belongs to the signed-in account and client that asked for it.
  bind: () => { const c = currentCaller(); return `${c?.subject ?? ''}\0${c?.client ?? ''}`; },
});

/** The call an approval is for: the tool and its arguments without confirm, as a SHA-256. */
export function argsHash(tool: string, input: Record<string, unknown>): string {
  const canonical = (v: unknown): unknown => Array.isArray(v) ? v.map(canonical)
    : v && typeof v === 'object' ? Object.fromEntries(Object.keys(v as object).sort().map(k => [k, canonical((v as Record<string, unknown>)[k])])) : v;
  const { confirm: _ignored, ...rest } = input;
  return createHash('sha256').update(tool).update('\0').update(JSON.stringify(canonical(rest))).digest('hex');
}

/** What the owner reads: the tool, then every argument; cents are also shown in dollars. */
export function approvalMessage(title: string, input: Record<string, unknown>, refusal: string): string {
  // Every value is JSON (strings quoted, line breaks escaped), so text inside an argument cannot pose as a line of the form.
  const lines = Object.entries(input).filter(([k]) => k !== 'confirm').map(([k, v]) => {
    const value = JSON.stringify(v) ?? 'null';
    const usd = /Cents$/.test(k) && typeof v === 'number' ? ` (USD ${(v / 100).toFixed(2)})` : '';
    return `${k}: ${value}${usd}`;
  });
  const why = refusal.replace(/^Error: /, '').replace(/ ?Confirm with the owner, then repeat the call with confirm: true\.?/, '').trim();
  const text = `Approve this Shopmonkey action? ${title}.${why ? ` ${why}` : ''}\n\n${lines.join('\n')}`;
  return text.length > MAX_SUMMARY ? `${text.slice(0, MAX_SUMMARY - 1)}…` : text;
}

export async function approvalForm(tool: string, title: string, input: Record<string, unknown>, refusal: string, ctx: ServerContext): Promise<InputRequiredResult> {
  return inputRequired({
    inputRequests: {
      [KEY]: inputRequired.elicit({
        message: approvalMessage(title, input, refusal),
        requestedSchema: {
          type: 'object',
          properties: { decision: { type: 'string', title: 'Decision', enum: ['approve', 'reject'], description: 'approve runs it once; reject sends nothing' } },
          required: ['decision'],
        },
      }),
    },
    requestState: await approvalCodec.mint({ t: tool, h: argsHash(tool, input), n: randomUUID() }, ctx),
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
