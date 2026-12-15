import type { Tool } from '@modelcontextprotocol/sdk/types.js';
import type { ToolHandlerMap } from '../types/tools.js';
import { ROUTES, WEBAPP_CENSUS, WEBAPP_CENSUS_BUILD, WEBAPP_NEVER, WEBAPP_ROUTES, coverageSummary } from '../catalog/index.js';
import { rateLimitStatus } from '../client.js';
import { callStatus } from '../status.js';

// server_status answers from memory: it never calls Shopmonkey, so it stays cheap and works while the key is broken.

export interface ToolCounts {
  /** Every tool the server registers. */
  registered: number;
  /** The tools tools/list shows with the current configuration (writes switch, scope IDs, profile). */
  listed: number;
}

export interface ServerSettings {
  version: string;
  writesEnabled: boolean;
  scopeConfigured: boolean;
  toolProfile: 'full' | 'compact';
  tools: ToolCounts;
}

let settings: () => ServerSettings = () => ({
  version: 'unknown', writesEnabled: false, scopeConfigured: false, toolProfile: 'full', tools: { registered: 0, listed: 0 },
});

/** server.ts registers how to read its own settings, so this module does not import the registry. */
export function setServerSettings(read: () => ServerSettings): void {
  settings = read;
}

export function statusSnapshot(now = Date.now()) {
  const s = settings();
  const coverage = coverageSummary();
  const calls = callStatus();
  const uptimeSeconds = Math.floor(process.uptime());
  return {
    server: 'shopmonkey-mcp-server',
    version: s.version,
    startedAt: new Date(now - uptimeSeconds * 1000).toISOString(),
    uptimeSeconds,
    catalog: {
      documentedRoutes: ROUTES.length,
      documentedReads: coverage.read,
      documentedWrites: coverage.write,
      webAppRoutes: WEBAPP_ROUTES.length,
      webAppCensus: { build: WEBAPP_CENSUS_BUILD, routes: WEBAPP_CENSUS.length, reads: WEBAPP_CENSUS.filter(r => r.access === 'read').length, neverCalled: Object.keys(WEBAPP_NEVER).length },
      tools: s.tools,
    },
    writesEnabled: s.writesEnabled,
    scopeConfigured: s.scopeConfigured,
    toolProfile: s.toolProfile,
    apiKeyConfigured: Boolean(process.env.SHOPMONKEY_API_KEY),
    shopmonkey: {
      lastSuccess: calls.lastSuccess,
      lastFailure: calls.lastFailure,
      // The key was refused (a 401, or the 403 a lost role permission gives) and nothing has worked since,
      // whatever else failed in between.
      keyRefused: calls.lastKeyRefusal !== null,
      lastKeyRefusal: calls.lastKeyRefusal,
      rateLimit: rateLimitStatus(now),
    },
  };
}

export const definitions: Tool[] = [
  {
    name: 'server_status',
    description: 'Health of this MCP server without calling Shopmonkey: version, uptime, catalog and tool counts, the time and route '
      + 'of the last successful Shopmonkey call and of the last failure (HTTP status and error code only), whether a 429 cool-down '
      + 'is holding requests and until when, whether writes are enabled, and keyRefused when the API key was refused since the last success.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
];

export const handlers: ToolHandlerMap = {
  server_status: async () => ({ content: [{ type: 'text', text: JSON.stringify(statusSnapshot(), null, 2) }] }),
};
