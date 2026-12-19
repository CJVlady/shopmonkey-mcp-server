import { readFileSync } from 'fs';
import { createHash } from 'crypto';
import { fileURLToPath } from 'url';
import { dirname, join } from 'path';
import { Server, type CallToolResult, type InputRequiredResult, type Tool as McpTool } from '@modelcontextprotocol/server';
import type { Tool, ToolHandlerMap } from './types/tools.js';
import { LEGACY_CONFIRM, isRead, toolAnnotations, toolTitle } from './tool-meta.js';
import { INSTRUCTIONS } from './instructions.js';
import { getPrompt, listPrompts } from './prompts.js';
import { RESOURCES, RESOURCE_TEMPLATES, readResource } from './resources.js';
import { reportException } from './telemetry.js';

import * as orders from './tools/orders.js';
import * as customers from './tools/customers.js';
import * as vehicles from './tools/vehicles.js';
import * as inventory from './tools/inventory.js';
import * as appointments from './tools/appointments.js';
import * as payments from './tools/payments.js';
import * as labor from './tools/labor.js';
import * as services from './tools/services.js';
import * as workflow from './tools/workflow.js';
import * as webhooks from './tools/webhooks.js';
import * as reports from './tools/reports.js';
import * as labels from './tools/labels.js';
import * as scopedApi from './tools/scoped-api.js';
import * as api from './tools/api.js';
import * as routeTools from './tools/route-tools.js';
import * as helpCenter from './tools/help-center.js';
import * as status from './tools/status.js';
import * as journalTools from './tools/journal.js';
import { journalToolCall, noteApproval } from './journal.js';
import { recordToolCall } from './tool-stats.js';
import { approvalCodec, approvalForm, approvalRequired, checkApproval, formsAvailable, isApprovalRefusal, type ApprovalState } from './approval.js';
import { OUTPUT_SCHEMAS, structuredAnswer } from './output-schemas.js';
import { REPEAT_ARGUMENT, callIdentity, claimCall, takesRepeat } from './repeat-guard.js';
import { markNote } from './agent-mark.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const pkg = JSON.parse(readFileSync(join(__dirname, '..', 'package.json'), 'utf-8')) as { version: string };

const toolModules = [
  orders,
  customers,
  vehicles,
  inventory,
  appointments,
  payments,
  labor,
  services,
  workflow,
  webhooks,
  reports,
  labels,
  scopedApi,
  api,
  routeTools,
  helpCenter,
  status,
  journalTools,
];

// Legacy tools in LEGACY_CONFIRM (src/tool-meta.ts) get a required confirm argument, like the catalog tools' gates.
const withConfirm = (tool: Tool): Tool => {
  if (!LEGACY_CONFIRM.has(tool.name)) return tool;
  const schema = tool.inputSchema;
  return {
    ...tool,
    inputSchema: {
      ...schema,
      properties: {
        ...(schema.properties ?? {}),
        confirm: { type: 'boolean', description: 'Must be true: this deletes data, can notify a customer or sends shop events outside. Ask the owner first.' },
      },
      required: [...(schema.required ?? []), 'confirm'],
    },
  };
};

// Create tools take repeat (src/repeat-guard.ts): the one way past the double-write check.
const withRepeat = (tool: Tool): Tool => takesRepeat(tool.name)
  ? { ...tool, inputSchema: { ...tool.inputSchema, properties: { ...(tool.inputSchema.properties ?? {}), repeat: REPEAT_ARGUMENT } } }
  : tool;

/**
 * An internal note gets the writing agent's letter (src/agent-mark.ts). A copy is changed, not the call's arguments,
 * so the journal and an owner approval see the call as it was made.
 */
function withAgentLetter(name: string, input: Record<string, unknown>): Record<string, unknown> {
  const note = name === 'add_internal_note'
    || (name === 'execute_api_write' && (input.routeId === 'POST /message/internal' || (String(input.method).toUpperCase() === 'POST' && /^(\/v3)?\/message\/internal$/.test(String(input.path)))));
  const body = input.body as Record<string, unknown> | undefined;
  if (!note || !body || typeof body !== 'object' || typeof body.text !== 'string') return input;
  return { ...input, body: { ...body, text: markNote(body.text) } };
}

const allDefinitions = toolModules.flatMap(m => m.definitions).map(withConfirm).map(withRepeat);
const definitionsByName = new Map(allDefinitions.map(t => [t.name, t]));
// What tools/list shows: each definition with its title and behaviour hints (src/tool-meta.ts), computed once.
// Read tools whose answer is an object this server builds also declare its shape (src/output-schemas.ts).
const listedDefinitions = allDefinitions.map(t => ({
  ...t, title: t.title ?? toolTitle(t.name), annotations: toolAnnotations(t),
  ...(OUTPUT_SCHEMAS.has(t.name) ? { outputSchema: OUTPUT_SCHEMAS.get(t.name) } : {}),
}) as McpTool);

/**
 * Adds structuredContent to a successful answer of a tool with an outputSchema. An answer that does not fit the
 * declared shape becomes an error that still carries the whole text, and is reported: a client that checks the schema
 * would otherwise reject the call, and the model would lose the data.
 */
function withStructure(name: string, result: CallToolResult): CallToolResult {
  if (result.isError) return result;
  const text = (result.content as Array<{ type: string; text?: string }>)[0]?.text ?? '';
  const answer = structuredAnswer(name, text);
  if (!answer) return result;
  if ('structured' in answer) return { ...result, structuredContent: answer.structured };
  reportException(new Error(`${name} answer does not match its outputSchema: ${answer.problem}`), { tool: name, layer: 'outputSchema' });
  return { content: [{ type: 'text', text: `Error: the answer did not match this tool's declared output (${answer.problem}). The answer follows:\n${text}` }], isError: true };
}

/**
 * Checks a call's top-level arguments against the tool's inputSchema before the handler runs: a missing required
 * argument is refused, and so is an argument the schema does not list when it sets additionalProperties: false.
 * Without this a misspelled filter (search_api_routes({ query }) instead of { text }) is silently ignored and the
 * call answers as if no filter was given.
 */
export function argumentError(tool: Tool, input: Record<string, unknown>): string | undefined {
  const schema = tool.inputSchema;
  const properties = Object.keys(schema.properties ?? {});
  if (schema.additionalProperties === false) {
    // confirm: true is harmless on a tool that needs none (clients that always send it keep working).
    const unknown = Object.keys(input).find(name => !properties.includes(name) && !(name === 'confirm' && input.confirm === true));
    if (unknown !== undefined) {
      return `${tool.name} has no argument "${unknown}" (allowed: ${properties.length ? properties.join(', ') : 'none'})`;
    }
  }
  const required = (schema.required ?? []) as string[];
  // A missing confirm is left to the confirm gates, which refuse with the approval marker (src/approval.ts).
  const missing = required.find(name => name !== 'confirm' && input[name] === undefined);
  if (missing !== undefined) return `${tool.name} needs the argument "${missing}" (required: ${required.join(', ')})`;
  return undefined;
}

const writesEnabled = (): boolean => process.env.MCP_ENABLE_WRITES === 'true';
const scopedNames = new Set(scopedApi.definitions.map(t => t.name));
const scopeConfigured = (): boolean => /^[A-Za-z0-9_-]{1,128}$/.test(process.env.SHOPMONKEY_COMPANY_ID ?? '') && /^[A-Za-z0-9_-]{1,128}$/.test(process.env.SHOPMONKEY_LOCATION_ID ?? '');
// SHOPMONKEY_TOOL_PROFILE=compact drops the named per-route tools for clients with a small tool budget;
// every route stays reachable through get_api_data / execute_api_write.
const routeToolNames = new Set(routeTools.definitions.map(t => t.name));
const compactProfile = (): boolean => process.env.SHOPMONKEY_TOOL_PROFILE === 'compact';
const toolAvailable = (name: string): boolean =>
  (!scopedNames.has(name) || scopeConfigured())
  && (!routeToolNames.has(name) || !compactProfile())
  && (writesEnabled() || isRead(name));

// The hash names the exact tool list a client should see: compare it (and the count) with what a client lists to spot a
// client that still holds an older list. It changes when a tool is added, removed or renamed, not when a description does.
const toolCounts = (): status.ToolCounts => {
  const listed = allDefinitions.filter(t => toolAvailable(t.name)).map(t => t.name).sort();
  return { registered: allDefinitions.length, listed: listed.length, hash: createHash('sha256').update(listed.join('\n')).digest('hex').slice(0, 12) };
};

status.setServerSettings(() => ({
  version: pkg.version,
  // Railway sets the deployed commit; null when run elsewhere.
  commit: process.env.RAILWAY_GIT_COMMIT_SHA ? process.env.RAILWAY_GIT_COMMIT_SHA.slice(0, 7) : null,
  writesEnabled: writesEnabled(),
  scopeConfigured: scopeConfigured(),
  toolProfile: compactProfile() ? 'compact' : 'full',
  tools: toolCounts(),
}));

const allHandlers: ToolHandlerMap = {};
for (const mod of toolModules) {
  for (const name of Object.keys(mod.handlers)) {
    if (allHandlers[name]) {
      console.error(`WARNING: Duplicate tool handler "${name}" — later registration overwrites earlier one`);
    }
    allHandlers[name] = mod.handlers[name];
  }
}

export function createServer(): Server {
  // Both protocol eras get the same server: initialize (2025) and server/discover (2026-07-28) carry the same
  // instructions and capabilities, and the same handlers answer tools, prompts and resources.
  const server = new Server(
    { name: 'shopmonkey-mcp-server', title: 'Shopmonkey', version: pkg.version },
    // requestState carries an owner-approval round (src/approval.ts): signed, bound to the caller, ten minutes.
    { capabilities: { tools: {}, prompts: {}, resources: {} }, instructions: INSTRUCTIONS, requestState: { verify: (state, ctx) => approvalCodec().verify(state, ctx) } }
  );

  // The definitions are plain JSON Schema (see Tool in types/tools.ts); the cast on listedDefinitions only restates
  // them in the SDK's stricter JSON types.
  server.setRequestHandler('tools/list', async () => ({
    tools: listedDefinitions.filter(t => toolAvailable(t.name)),
  }));

  server.setRequestHandler('prompts/list', async () => ({ prompts: listPrompts() }));
  server.setRequestHandler('prompts/get', async (request) => getPrompt(request.params.name, request.params.arguments));

  server.setRequestHandler('resources/list', async () => ({ resources: RESOURCES }));
  server.setRequestHandler('resources/templates/list', async () => ({ resourceTemplates: RESOURCE_TEMPLATES }));
  server.setRequestHandler('resources/read', async (request) => readResource(request.params.uri, toolCounts()));

  server.setRequestHandler('tools/call', async (request, ctx) => {
    const { name, arguments: args } = request.params;
    const handler = allHandlers[name];

    if (!handler || !toolAvailable(name)) {
      return {
        content: [{ type: 'text', text: `Unknown tool: ${name}` }],
        isError: true,
      };
    }

    const input = (args ?? {}) as Record<string, unknown>;
    const forms = formsAvailable(ctx);
    const state = forms ? ctx.mcpReq.requestState<ApprovalState>() : undefined;
    const gated = async (): Promise<CallToolResult> => {
      // Arguments first: the owner is never asked to approve a call that could not run.
      const invalid = argumentError(definitionsByName.get(name)!, input);
      if (invalid) return { content: [{ type: 'text', text: `Error: ${invalid}` }], isError: true };
      if (LEGACY_CONFIRM.has(name) && input.confirm !== true) {
        return approvalRequired(`${name} deletes data, can notify a customer or sends shop events outside. Confirm with the owner, then repeat the call with confirm: true.`);
      }
      // A tolerated confirm: true on a tool that takes none goes no further than this check.
      if (LEGACY_CONFIRM.has(name) || !('confirm' in (definitionsByName.get(name)!.inputSchema.properties ?? {}))) delete input.confirm;
      // repeat is for the double-write check only; handlers never see it.
      const { repeat: _repeat, ...callArgs } = input;
      return await handler(withAgentLetter(name, callArgs)) as CallToolResult;
    };
    // Owner approval (src/approval.ts). With a form-capable client the model's confirm flag does not count: a gated
    // action is shown to the owner, and runs once, only on approve. Without one, confirm: true still unlocks it.
    // Double-write check (src/repeat-guard.ts): a create identical to one written in the last 10 minutes, or to one
    // still running, is refused before anything is sent (and the refusal is journaled). The running mark is released
    // only after the journal row is written, so an identical call never slips in between.
    let release = (): void => {};
    const run = async (): Promise<CallToolResult | InputRequiredResult> => {
      const claim = claimCall(name, input);
      if ('refusal' in claim) return { content: [{ type: 'text', text: `Error: ${claim.refusal}` }], isError: true };
      release = claim.release;
      return approvedRun();
    };
    const approvedRun = async (): Promise<CallToolResult | InputRequiredResult> => {
      if (forms && state) {
        const answer = checkApproval(name, input, state, ctx);
        if (!answer.ok) {
          noteApproval('declined');
          return { content: [{ type: 'text', text: answer.text }], isError: true };
        }
        noteApproval('form');
        input.confirm = true;
        return gated();
      }
      if (forms) {
        delete input.confirm;
        const first = await gated();
        // A gate refused before anything was sent: ask the owner instead of the model.
        if (isApprovalRefusal(first)) {
          const text = (first.content as Array<{ text?: string }>)[0]?.text ?? '';
          const form = await approvalForm(name, toolTitle(name), input, text, ctx);
          return form ?? { content: [{ type: 'text', text: 'Error: this action is too large to show the owner in full, so it was not sent. Split it into smaller calls.' }], isError: true };
        }
        return first;
      }
      if (input.confirm === true) noteApproval('confirm_flag');
      return gated();
    };

    // Per-tool calls, errors and latency for server_status (src/tool-stats.ts), reads included.
    const started = performance.now();
    const measured = <T,>(result: T): T => {
      recordToolCall(name, performance.now() - started, (result as { isError?: unknown })?.isError === true);
      return result;
    };
    try {
      // Every call of a tool that can write is journaled, refusals and dry runs included (src/journal.ts).
      if (!isRead(name)) {
        try {
          return measured(await journalToolCall(name, input, run, callIdentity(name, input)));
        } finally {
          release();
        }
      }
      const result = await run();
      return measured('content' in result ? withStructure(name, result as CallToolResult) : result);
    } catch (error) {
      // A Shopmonkey refusal is the upstream's answer (serious ones are reported by the client); anything else that
      // throws here is a fault in this server.
      if (!(error instanceof Error && error.name === 'ShopmonkeyRequestError')) reportException(error, { tool: name });
      const message = error instanceof Error ? error.message : String(error);
      return measured({
        content: [{ type: 'text' as const, text: `Error: ${message}` }],
        isError: true,
      });
    }
  });

  return server;
}
