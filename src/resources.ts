import { ResourceNotFoundError, type ListResourceTemplatesResult, type ReadResourceResult, type Resource } from '@modelcontextprotocol/server';
import { ROUTES, WEBAPP_CENSUS, WEBAPP_CENSUS_BUILD, WEBAPP_NEVER, WEBAPP_ROUTES, coverageSummary, neverRoutes } from './catalog/index.js';
import { handlers as catalogTools } from './tools/api.js';
import type { ToolCounts } from './tools/status.js';

// Read-only MCP resources built from the route catalog in this process: no Shopmonkey call, no customer data.

const SUMMARY = 'shopmonkey://catalog/summary';
const NEVER = 'shopmonkey://never';
const ROUTE_PREFIX = 'shopmonkey://route/';

export const RESOURCES: Resource[] = [
  {
    uri: SUMMARY,
    name: 'catalog-summary',
    title: 'Route catalog summary',
    description: 'How many Shopmonkey routes this server reaches: documented, web-app curated, web-app census reads and writes, refused, and the tool counts.',
    mimeType: 'application/json',
  },
  {
    uri: NEVER,
    name: 'never-routes',
    title: 'Refused routes',
    description: 'Every route an agent must never call (API keys, sign-in, billing, payouts, credentials, staff tools, the customer portal), with the reason. A call to one is refused before anything is sent.',
    mimeType: 'application/json',
  },
];

export const RESOURCE_TEMPLATES: ListResourceTemplatesResult['resourceTemplates'] = [
  {
    uriTemplate: `${ROUTE_PREFIX}{routeId}`,
    name: 'api-route',
    title: 'API route contract',
    description: 'The contract of one route, as get_api_route returns it. routeId is "<METHOD> <path>" URL-encoded, e.g. shopmonkey://route/GET%20%2Forder%2F%3Aid.',
    mimeType: 'application/json',
  },
];

function catalogSummary(tools: ToolCounts) {
  const documented = coverageSummary();
  const censusReads = WEBAPP_CENSUS.filter(r => r.access === 'read').length;
  const never = Object.keys(neverRoutes()).length;
  return {
    documented: { routes: ROUTES.length, reads: documented.read, writes: documented.write, resources: documented.resources },
    webApp: {
      curated: WEBAPP_ROUTES.length,
      census: { build: WEBAPP_CENSUS_BUILD, routes: WEBAPP_CENSUS.length, reads: censusReads, writes: WEBAPP_CENSUS.length - censusReads },
    },
    never: { routes: never, documented: never - Object.keys(WEBAPP_NEVER).length, webApp: Object.keys(WEBAPP_NEVER).length },
    tools,
  };
}

const json = (uri: string, value: unknown): ReadResourceResult => ({
  contents: [{ uri, mimeType: 'application/json', text: JSON.stringify(value, null, 2) }],
});

/** resources/read. Throws ResourceNotFoundError (JSON-RPC -32602) for a URI this server does not serve. */
export async function readResource(uri: string, tools: ToolCounts): Promise<ReadResourceResult> {
  if (uri === SUMMARY) return json(uri, catalogSummary(tools));
  if (uri === NEVER) {
    const routes = Object.entries(neverRoutes()).map(([routeId, reason]) => ({ routeId, reason }))
      .sort((a, b) => a.routeId.localeCompare(b.routeId));
    return json(uri, { total: routes.length, routes });
  }
  if (uri.startsWith(ROUTE_PREFIX)) {
    let routeId: string;
    try {
      routeId = decodeURIComponent(uri.slice(ROUTE_PREFIX.length));
    } catch {
      throw new ResourceNotFoundError(uri, `Resource not found: ${uri} (routeId is not valid URL encoding)`);
    }
    // The same answer as the get_api_route tool, including its refusal of never-routes and unknown ids.
    const answer = await catalogTools.get_api_route({ routeId });
    const text = answer.content[0]?.text ?? '';
    if (answer.isError) throw new ResourceNotFoundError(uri, `Resource not found: ${uri} (${text.replace(/^Error: /, '')})`);
    return { contents: [{ uri, mimeType: 'application/json', text }] };
  }
  throw new ResourceNotFoundError(uri);
}
