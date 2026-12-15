import { readFileSync } from 'fs';
import { createHash } from 'crypto';
import { fileURLToPath } from 'url';
import { dirname, join } from 'path';
import { Server, type CallToolResult, type Tool as McpTool } from '@modelcontextprotocol/server';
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
import { journalToolCall } from './journal.js';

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

const allDefinitions = toolModules.flatMap(m => m.definitions).map(withConfirm);
const definitionsByName = new Map(allDefinitions.map(t => [t.name, t]));
// What tools/list shows: each definition with its title and behaviour hints (src/tool-meta.ts), computed once.
const listedDefinitions = allDefinitions.map(t => ({ ...t, title: t.title ?? toolTitle(t.name), annotations: toolAnnotations(t) }) as McpTool);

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
  const missing = required.find(name => input[name] === undefined);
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
    { capabilities: { tools: {}, prompts: {}, resources: {} }, instructions: INSTRUCTIONS }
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

  server.setRequestHandler('tools/call', async (request) => {
    const { name, arguments: args } = request.params;
    const handler = allHandlers[name];

    if (!handler || !toolAvailable(name)) {
      return {
        content: [{ type: 'text', text: `Unknown tool: ${name}` }],
        isError: true,
      };
    }

    const input = (args ?? {}) as Record<string, unknown>;
    const run = async (): Promise<CallToolResult> => {
      if (LEGACY_CONFIRM.has(name) && input.confirm !== true) {
        return {
          content: [{ type: 'text', text: `Error: ${name} deletes data, can notify a customer or sends shop events outside. Confirm with the owner, then repeat the call with confirm: true.` }],
          isError: true,
        };
      }
      const invalid = argumentError(definitionsByName.get(name)!, input);
      if (invalid) return { content: [{ type: 'text', text: `Error: ${invalid}` }], isError: true };
      // A tolerated confirm: true on a tool that takes none goes no further than this check.
      if (LEGACY_CONFIRM.has(name) || !('confirm' in (definitionsByName.get(name)!.inputSchema.properties ?? {}))) delete input.confirm;
      return await handler(input) as CallToolResult;
    };

    try {
      // Every call of a tool that can write is journaled, refusals and dry runs included (src/journal.ts).
      return isRead(name) ? await run() : await journalToolCall(name, input, run);
    } catch (error) {
      // A Shopmonkey refusal is the upstream's answer (serious ones are reported by the client); anything else that
      // throws here is a fault in this server.
      if (!(error instanceof Error && error.name === 'ShopmonkeyRequestError')) reportException(error, { tool: name });
      const message = error instanceof Error ? error.message : String(error);
      return {
        content: [{ type: 'text', text: `Error: ${message}` }],
        isError: true,
      };
    }
  });

  return server;
}
