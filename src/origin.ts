// DNS-rebinding guard for the MCP endpoint (MCP transport spec: servers must validate Origin). A browser page on another
// site can reach the server under a name it controls; the Host and Origin it sends then name that site, not ours.
// OAuth pages, /health and /ready are not guarded: browsers and probes visit those by design.

const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);
// Browser-based MCP clients that may call the server directly. Allowing them adds no rebinding risk: an attacking
// page's Origin is its own site, never one of these.
const CLIENT_ORIGINS = ['https://claude.ai', 'https://chatgpt.com', 'https://chat.openai.com'];

function list(value: string | undefined): string[] {
  return (value ?? '').split(',').map(s => s.trim().toLowerCase().replace(/\/+$/, '')).filter(Boolean);
}

function hostnameOf(hostHeader: string): string {
  const h = hostHeader.trim().toLowerCase();
  if (h.startsWith('[')) return h.slice(0, h.indexOf(']') + 1);
  return h.split(':')[0];
}

export interface OriginPolicy { hosts: Set<string>; origins: Set<string> }

/** The hosts and origins the MCP endpoint answers: EXTERNAL_URL's, loopback, and MCP_ALLOWED_HOSTS / MCP_ALLOWED_ORIGINS. */
export function originPolicy(env: NodeJS.ProcessEnv = process.env): OriginPolicy {
  const hosts = new Set<string>(LOOPBACK);
  const origins = new Set<string>(CLIENT_ORIGINS);
  const external = (env.EXTERNAL_URL ?? '').trim();
  if (external) {
    try {
      const u = new URL(external);
      hosts.add(u.hostname.toLowerCase());
      origins.add(u.origin.toLowerCase());
    } catch { /* oauthConfigError refuses a bad EXTERNAL_URL at start */ }
  }
  for (const h of list(env.MCP_ALLOWED_HOSTS)) hosts.add(hostnameOf(h));
  for (const o of list(env.MCP_ALLOWED_ORIGINS)) origins.add(o);
  return { hosts, origins };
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
let last: { reason: string; host: string | null; origin: string | null; at: string } | null = null;

/** Counts a refusal for server_status. Host and Origin are site names, not secrets; both are cut to 200 characters. */
export function noteOriginRefusal(reason: string, host: string | undefined, origin: string | undefined, now = new Date()): void {
  refused += 1;
  last = { reason, host: host ? host.slice(0, 200) : null, origin: origin ? origin.slice(0, 200) : null, at: now.toISOString() };
}

export function originGuardStatus(): { refused: number; last: typeof last } {
  return { refused, last };
}

export function resetOriginGuard(): void {
  refused = 0;
  last = null;
}
