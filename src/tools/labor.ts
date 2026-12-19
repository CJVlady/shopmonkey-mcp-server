import type { Tool } from '../types/tools.js';
import { shopmonkeyRequest, sanitizePathParam, getDefaultLocationId, fetchAllRecords } from '../client.js';
import { listTimeWindow } from './time-window.js';
import { readOrderServices } from './services.js';
import type { User } from '../types/shopmonkey.js';
import type { ToolHandlerMap } from '../types/tools.js';

export const definitions: Tool[] = [
  {
    name: 'list_labor',
    description: 'List the labor line items on a service. Shopmonkey nests labor under order > service, so both orderId and serviceId are required — call list_services with an orderId first to get the serviceId.',
    inputSchema: {
      type: 'object' as const,
      additionalProperties: false,
      properties: {
        orderId: { type: 'string', description: 'The work order ID the service belongs to' },
        serviceId: { type: 'string', description: 'The service ID to list labor line items for' },
      },
      required: ['orderId', 'serviceId'],
    },
  },
  {
    name: 'assign_technician',
    description:
      "Assign a technician to labor line items on a work order. Give it the orderId and a technicianId from list_users; " +
      'omit laborIds to assign every labor line on the order, which is the usual intent. ' +
      'Each assignment is read back and verified, and the result reports per line whether it actually took.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        orderId: { type: 'string', description: 'The work order ID the labor line items belong to' },
        laborIds: { type: 'array', items: { type: 'string' }, description: 'Labor line item IDs to assign. Omit to assign every labor line on the order.' },
        technicianId: { type: 'string', description: 'The technician/user ID to assign (from list_users)' },
      },
      required: ['orderId', 'technicianId'],
      additionalProperties: false,
    },
  },
  {
    name: 'list_timeclock',
    description: 'List time clock events overlapping the requested interval. Filtered results are paged by clock-in and event ID. Open timers are provisional. Incomplete searches fail without returning a partial list.',
    inputSchema: {
      type: 'object' as const,
      additionalProperties: false,
      properties: {
        userId: { type: 'string', description: 'Filter by user/technician ID' },
        locationId: { type: 'string', description: 'Filter by location ID. Defaults to SHOPMONKEY_LOCATION_ID env var if set.' },
        startDate: { type: 'string', description: 'Inclusive start. Use YYYY-MM-DD for UTC midnight or a timestamp with Z or an explicit offset.' },
        endDate: { type: 'string', description: 'Exclusive timestamp with Z or an explicit offset. A date-only YYYY-MM-DD includes that UTC day.' },
        limit: { type: 'integer', minimum: 1, description: 'Maximum number of results to return (default: 25)' },
        skip: { type: 'integer', minimum: 0, description: 'Number of records to skip for pagination (default: 0)' },
      },
    },
  },
  {
    name: 'list_users',
    description: 'List shop users and technicians from Shopmonkey. Pass active: true for the current team only (deactivated '
      + 'users stay in the list otherwise). Each user\'s sign-in metadata (IP address, location, session) is left out.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        active: { type: 'boolean', description: 'true: only active users; false: only deactivated users; omit for all' },
        locationId: { type: 'string', description: 'Filter by location ID. Defaults to SHOPMONKEY_LOCATION_ID env var if set.' },
        limit: { type: 'number', description: 'Maximum number of results to return (default: 25)' },
        skip: { type: 'number', description: 'Number of records to skip for pagination (default: 0)' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'get_user',
    description: 'Get detailed information about a single shop user or technician by their ID.',
    inputSchema: { type: 'object' as const, properties: { id: { type: 'string', description: 'The user/technician ID' } }, required: ['id'], additionalProperties: false },
  },
];

/** list_users with active reads at most this many users before it filters (a shop has a few dozen). */
const USER_SCAN = 1000;

/** A user's `meta` is Shopmonkey's request trail (IP address, map position, session and request IDs): not shop data. */
function withoutSignInMeta<T>(user: T): T {
  if (!user || typeof user !== 'object') return user;
  const { meta: _meta, ...rest } = user as Record<string, unknown>;
  return rest as T;
}

function applyDefaultLocation(params: Record<string, string>): void {
  if (!params.locationId) {
    const defaultId = getDefaultLocationId();
    if (defaultId) params.locationId = defaultId;
  }
}

export const handlers: ToolHandlerMap = {
  async list_labor(args) {
    if (!args.orderId) return { content: [{ type: 'text', text: 'Error: orderId is required' }], isError: true };
    if (!args.serviceId) return { content: [{ type: 'text', text: 'Error: serviceId is required' }], isError: true };

    if (typeof args.orderId !== 'string' || typeof args.serviceId !== 'string'
        || Object.keys(args).some(k => k !== 'orderId' && k !== 'serviceId')) {
      return { content: [{ type: 'text', text: 'Error: expected only orderId and serviceId strings' }], isError: true };
    }
    const services = await readOrderServices(args.orderId);
    const service = services?.find(entry => entry.id === args.serviceId);
    if (!service || !Array.isArray(service.labors)) {
      return { content: [{ type: 'text', text: 'Error: labor unavailable or inconsistent for the requested order and service' }], isError: true };
    }
    const data = service.labors;
    return { content: [{ type: 'text', text: JSON.stringify(data) }] };
  },
  async assign_technician(args) {
    if (!args.orderId) return { content: [{ type: 'text', text: 'Error: orderId is required' }], isError: true };
    if (!args.technicianId) return { content: [{ type: 'text', text: 'Error: technicianId is required' }], isError: true };

    const orderId = sanitizePathParam(String(args.orderId));
    const technicianId = String(args.technicianId);
    const requested = Array.isArray(args.laborIds) ? args.laborIds.map(String) : null;

    // Labor lives at order > service > labor, and a labor id alone is not
    // enough to address it. The order is read first to map each labor line to
    // its parent service, which also means the caller can omit laborIds and
    // get every line on the order.
    //
    // The documented bulk route, PUT /order/:id/labor_bulk, answers "Route not
    // found" on a live shop, so each line is written individually via
    // PUT /order/:orderId/service/:serviceId/labor/:laborId — which is also
    // documented, and does exist.
    //
    // Services come from GET /order/:id/service, not from GET /order/:id. The
    // order resource embeds services in the body it returns from a POST or PUT
    // but not in a plain GET, which is an easy and silent way to conclude an
    // order has no labor on it.
    const services = await shopmonkeyRequest<unknown[]>('GET', `/order/${orderId}/service`);
    if (!Array.isArray(services)) {
      return { content: [{ type: 'text', text: JSON.stringify({ error: 'unexpected response listing services' }) }], isError: true };
    }

    const targets: { laborId: string; serviceId: string; name: string }[] = [];
    for (const s of services) {
      const svc = s as Record<string, unknown>;
      const serviceId = String(svc.id ?? '');
      const labors = Array.isArray(svc.labors) ? svc.labors : [];
      for (const l of labors) {
        const lab = l as Record<string, unknown>;
        const laborId = String(lab.id ?? '');
        if (!laborId || !serviceId) continue;
        if (requested && !requested.includes(laborId)) continue;
        targets.push({ laborId, serviceId, name: String(lab.name ?? '') });
      }
    }

    if (targets.length === 0) {
      return {
        content: [{ type: 'text', text: JSON.stringify({
          error: 'no matching labor line items',
          detail: requested
            ? 'None of the given laborIds were found on this order. Labor ids are per-order; check them with list_services / list_labor.'
            : 'This order has no labor line items yet. Add a service with labor before assigning a technician.',
        }) }],
        isError: true,
      };
    }

    const results: Record<string, unknown>[] = [];
    for (const t of targets) {
      try {
        await shopmonkeyRequest(
          'PUT',
          `/order/${orderId}/service/${sanitizePathParam(t.serviceId)}/labor/${sanitizePathParam(t.laborId)}`,
          { technicianId }
        );
        results.push({ laborId: t.laborId, name: t.name, assigned: 'pending verification' });
      } catch (err) {
        results.push({ laborId: t.laborId, name: t.name, assigned: false, error: err instanceof Error ? err.message : String(err) });
      }
    }

    // Read the order back. Shopmonkey accepts unknown fields and answers 200
    // without applying them, so a successful PUT is not evidence the
    // technician was set — only the stored value is.
    const after = await shopmonkeyRequest<unknown[]>('GET', `/order/${orderId}/service`);
    const stored = new Map<string, unknown>();
    for (const s of (Array.isArray(after) ? after : [])) {
      for (const l of (Array.isArray((s as Record<string, unknown>).labors) ? (s as Record<string, unknown>).labors as unknown[] : [])) {
        const lab = l as Record<string, unknown>;
        stored.set(String(lab.id), lab.technicianId);
      }
    }

    let confirmed = 0;
    for (const r of results) {
      const actual = stored.get(String(r.laborId));
      const ok = actual === technicianId;
      r.assigned = ok;
      if (ok) confirmed++;
      else if (!r.error) r.error = `technicianId is ${actual === null || actual === undefined ? 'still unset' : String(actual)} after the write`;
    }

    return {
      content: [{ type: 'text', text: JSON.stringify({
        orderId: args.orderId,
        technicianId,
        laborLines: targets.length,
        confirmed,
        allConfirmed: confirmed === targets.length,
        results,
      }) }],
      isError: confirmed === 0,
    };
  },
  async list_timeclock(args) {
    const data = await listTimeWindow(args);
    return { content: [{ type: 'text', text: JSON.stringify(data) }] };
  },

  async list_users(args) {
    const params: Record<string, string> = {};
    if (args.locationId !== undefined) params.locationId = String(args.locationId);
    applyDefaultLocation(params);
    if (typeof args.active === 'boolean') {
      // Shopmonkey has no active filter on GET /user: read every page, then filter and page here, so skip counts
      // matching users and none past the first page is missed.
      const { records, truncated } = await fetchAllRecords<User>('/user', params, { maxRecords: USER_SCAN });
      if (truncated) return { content: [{ type: 'text', text: `Error: the shop has more than ${USER_SCAN} users; list them without active and page with skip` }], isError: true };
      const skip = args.skip === undefined ? 0 : Number(args.skip);
      const limit = args.limit === undefined ? 25 : Number(args.limit);
      const rows = records.filter(u => (u as { active?: unknown }).active === args.active).slice(skip, skip + limit).map(withoutSignInMeta);
      return { content: [{ type: 'text', text: JSON.stringify(rows) }] };
    }
    if (args.limit !== undefined) params.limit = String(args.limit);
    if (args.skip !== undefined) params.skip = String(args.skip);
    const data = await shopmonkeyRequest<User[]>('GET', '/user', undefined, params);
    const rows = Array.isArray(data) ? data.map(withoutSignInMeta) : data;
    return { content: [{ type: 'text', text: JSON.stringify(rows) }] };
  },

  async get_user(args) {
    if (!args.id) return { content: [{ type: 'text', text: 'Error: id is required' }], isError: true };
    const data = await shopmonkeyRequest<User>('GET', `/user/${sanitizePathParam(String(args.id))}`);
    return { content: [{ type: 'text', text: JSON.stringify(data) }] };
  },
};
