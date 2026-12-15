// DNS-rebinding guard for the MCP endpoint (MCP transport spec: servers must validate Origin). A browser page on another
// site can reach the server under a name it controls; the Host and Origin it sends then name that site, not ours.
// OAuth pages, /health and /ready are not guarded: browsers and probes visit those by design.

const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);
// Browser-based MCP clients that may call the server directly. Allowing them adds no rebinding risk: an attacking
// page's Origin is its own site, never one of these.
const CLIENT_ORIGINS = ['https://claude.ai', 'https://chatgpt.com', 'https://chat.openai.com'];

function list(value: string | undefined): string[] {
  return (value ?? '').split(',').map(s => s.trim()).filter(Boolean);
}

/** The host name of a Host header: lower case, no port, no trailing dot; IPv6 keeps its brackets. */
function hostnameOf(hostHeader: string): string {
  const h = hostHeader.trim().toLowerCase();
  const name = h.startsWith('[') ? h.slice(0, h.indexOf(']') + 1) : h.split(':')[0];
  return name.endsWith('.') ? name.slice(0, -1) : name;
}

const HOST_NAME = /^(\[[0-9a-f:.]+\]|[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*)$/;

export interface OriginPolicy { hosts: Set<string>; origins: Set<string>; dropped: string[] }

/**
 * The hosts and origins the MCP endpoint answers: EXTERNAL_URL's, loopback, and MCP_ALLOWED_HOSTS / MCP_ALLOWED_ORIGINS.
 * List entries go through the same parsing as the headers (a URL in the host list gives its host name; an origin is
 * reduced to scheme, host and non-default port). Entries that cannot be used are returned in dropped.
 */
export function originPolicy(env: NodeJS.ProcessEnv = process.env): OriginPolicy {
  const hosts = new Set<string>(LOOPBACK);
  const origins = new Set<string>(CLIENT_ORIGINS);
  const dropped: string[] = [];
  const external = (env.EXTERNAL_URL ?? '').trim();
  if (external) {
    try {
      const u = new URL(external);
      hosts.add(u.hostname.toLowerCase());
      origins.add(u.origin.toLowerCase());
    } catch { /* oauthConfigError refuses a bad EXTERNAL_URL at start */ }
  }
  for (const entry of list(env.MCP_ALLOWED_HOSTS)) {
    let name: string;
    try { name = entry.includes('://') ? hostnameOf(new URL(entry).host) : hostnameOf(entry); } catch { name = ''; }
    if (HOST_NAME.test(name)) hosts.add(name);
    else dropped.push(`MCP_ALLOWED_HOSTS: ${entry.slice(0, 100)}`);
  }
  for (const entry of list(env.MCP_ALLOWED_ORIGINS)) {
    let origin = 'null';
    try { origin = new URL(entry).origin.toLowerCase(); } catch { /* dropped below */ }
    if (origin !== 'null') origins.add(origin);
    else dropped.push(`MCP_ALLOWED_ORIGINS: ${entry.slice(0, 100)}`);
  }
  return { hosts, origins, dropped };
}

/** Why a request must be refused, or null. A missing Origin is fine: server-side clients send none. */
export function originRefusal(host: string | undefined, origin: string | undefined, policy: OriginPolicy): string | null {
  if (!host || !policy.hosts.has(hostnameOf(host))) return 'host not allowed';
  if (origin === undefined) return null;
  let o: URL;
  try { o = new URL(origin); } catch { return 'origin not allowed'; }
  if (o.origin === 'null') return 'origin not allowed';
  if (policy.origins.has(o.origin.toLowerCase())) return null;
  if (LOOPBACK.has(o.hostname.toLowerCase()) && LOOPBACK.has(hostnameOf(host))) return null;
  return 'origin not allowed';
}

let refused = 0;
let last: { reason: string; at: string } | null = null;

/** The host and origin of a refused request, shaped for the server log: a site name, or "(invalid)". */
export function refusalSites(host: string | undefined, origin: string | undefined): { host: string | null; origin: string | null } {
  const name = host === undefined ? null : hostnameOf(host);
  let site: string | null = null;
  if (origin !== undefined) {
    try {
      const u = new URL(origin);
      site = u.origin !== 'null' && HOST_NAME.test(u.hostname) && u.origin.length <= 253 ? u.origin : '(invalid)';
    } catch { site = '(invalid)'; }
  }
  return { host: name === null ? null : HOST_NAME.test(name) && name.length <= 253 ? name : '(invalid)', origin: site };
}

/**
 * Counts a refusal for server_status. Anyone can send these headers without a token and the model reads server_status,
 * so it keeps only the reason and the time; the host and origin go to the server log (refusalSites).
 */
export function noteOriginRefusal(reason: string, now = new Date()): void {
  refused += 1;
  last = { reason, at: now.toISOString() };
}

export function originGuardStatus(): { refused: number; last: typeof last } {
  return { refused, last };
}

export function resetOriginGuard(): void {
  refused = 0;
  last = null;
}
