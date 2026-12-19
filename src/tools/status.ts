import type { Tool } from '../types/tools.js';
import type { ToolHandlerMap } from '../types/tools.js';
import { ROUTES, WEBAPP_CENSUS, WEBAPP_CENSUS_BUILD, WEBAPP_NEVER, WEBAPP_ROUTES, coverageSummary } from '../catalog/index.js';
import { rateLimitStatus } from '../client.js';
import { resilienceStatus } from '../resilience.js';
import { callStatus } from '../status.js';
import { journalStatus } from '../journal.js';
import { originGuardStatus } from '../origin.js';
import { toolStats } from '../tool-stats.js';

// server_status answers from memory: it never calls Shopmonkey, so it stays cheap and works while the key is broken.

export interface ToolCounts {
  /** Every tool the server registers. */
  registered: number;
  /** The tools tools/list shows with the current configuration (writes switch, scope IDs, profile). */
  listed: number;
  /** First 12 hex of the SHA-256 of the listed tool names, sorted: a client listing other names holds an older list. */
  hash: string;
}

export interface ServerSettings {
  version: string;
  /** Deployed commit (7 characters), when the host says. */
  commit: string | null;
  writesEnabled: boolean;
  scopeConfigured: boolean;
  toolProfile: 'full' | 'compact';
  tools: ToolCounts;
}

let settings: () => ServerSettings = () => ({
  version: 'unknown', commit: null, writesEnabled: false, scopeConfigured: false, toolProfile: 'full', tools: { registered: 0, listed: 0, hash: '' },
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
    commit: s.commit,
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
    // The write journal (get_write_journal): durable false means it is in memory only and a restart loses it.
    journal: journalStatus(),
    originGuard: originGuardStatus(),
    shopmonkey: {
      lastSuccess: calls.lastSuccess,
      lastFailure: calls.lastFailure,
      // The key was refused (a 401, or the 403 a lost role permission gives) and nothing has worked since,
      // whatever else failed in between.
      keyRefused: calls.lastKeyRefusal !== null,
      lastKeyRefusal: calls.lastKeyRefusal,
      rateLimit: rateLimitStatus(now),
      // Pacing from Shopmonkey's rate-limit headers and the failure circuit.
      ...resilienceStatus(now),
    },
    // Every tool call since the process started, reads included: calls, errors and latency per tool, and the where
    // filters refused because Shopmonkey would have ignored them.
    toolCalls: toolStats(),
  };
}

export const definitions: Tool[] = [
  {
    name: 'server_status',
    description: 'Health of this MCP server without calling Shopmonkey: version, deployed commit, uptime, catalog and tool counts with the hash of '
      + 'the listed tool names (a client listing fewer tools holds an older list: start a new session), the time and route '
      + 'of the last successful Shopmonkey call and of the last failure (HTTP status and error code only), whether a 429 cool-down '
      + 'is holding requests and until when, whether writes are enabled, keyRefused when the API key was refused since the last success, '
      + 'the write journal (durable, rows, last entry), the rate-limit budget Shopmonkey last reported (pace), whether requests '
      + 'are paused after Shopmonkey failed 5 times in a row (circuit).',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
];

export const handlers: ToolHandlerMap = {
  server_status: async () => ({ content: [{ type: 'text', text: JSON.stringify(statusSnapshot()) }] }),
};
