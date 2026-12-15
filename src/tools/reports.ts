// Composite report tools aggregate Shopmonkey list endpoints client-side.
// Shopmonkey has no native /report endpoint — these tools compose the data from
// existing list endpoints. All tools return raw JSON (not Markdown) for
// downstream processing flexibility.
//
// These reports cannot narrow the date range at the API: Shopmonkey's flat list
// endpoints accept date params and ignore them. Order-based reports therefore
// page the full order list and filter here, reporting `truncated` when the
// safety cap is reached; the appointment report uses /appointment/search, whose
// structured where filter does work server-side. See docs/LIMITATIONS.md.
import { id, instant, requireEvidence } from './read-page.js';
import { activeBoard } from './active-board.js';
import { orderWindow } from './order-window.js';
import type { Tool } from '@modelcontextprotocol/sdk/types.js';
import { shopmonkeyRequest, getDefaultLocationId, toDateRangeBoundary } from '../client.js';
import type { Appointment } from '../types/shopmonkey.js';
import type { ToolHandlerMap } from '../types/tools.js';

export const definitions: Tool[] = [
  {
    name: 'report_revenue_summary',
    description: 'Summarize orders by invoicedDate and current status in integer cents. Uses current paid amounts including partial payments. Inclusive dates use UTC. Supply explicit offsets for local timestamps. Check truncated before using totals. This is an invoice cohort, not a cash receipts report.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        startDate: { type: 'string', description: 'Start date in ISO 8601 format (e.g., "2026-04-01")' },
        endDate: { type: 'string', description: 'End date in ISO 8601 format (e.g., "2026-04-30")' },
        locationId: { type: 'string', description: 'Filter by location ID. Defaults to SHOPMONKEY_LOCATION_ID env var if set.' },
      },
      required: ['startDate', 'endDate'],
      additionalProperties: false,
    },
  },
  {
    name: 'report_appointment_summary',
    description: 'Generate an appointment summary for a date range. Counts appointments by confirmation status (Confirmed/Declined/NoResponse). Uses the /appointment/search endpoint, which filters by date server-side.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        startDate: { type: 'string', description: 'Start date in ISO 8601 format (e.g., "2026-04-01")' },
        endDate: { type: 'string', description: 'End date in ISO 8601 format (e.g., "2026-04-30")' },
        locationId: { type: 'string', description: 'Filter by location ID. Defaults to SHOPMONKEY_LOCATION_ID env var if set.' },
      },
      required: ['startDate', 'endDate'],
      additionalProperties: false,
    },
  },
  {
    name: 'report_open_estimates',
    description: 'List all open (unauthorized) estimates, showing their age in days. Useful for follow-up on stale estimates. Only active, explicitly unauthorized estimates qualify. An explicit locationId also returns activeBoard with minimal routing fields for all active document types at that location. Check scannedOrders and truncated. A matching digest verifies only repeatability of the listed header fields.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        locationId: { type: 'string', description: 'Filter by location ID. Defaults to SHOPMONKEY_LOCATION_ID env var if set.' },
      },
      additionalProperties: false,
    },
  },
];

const SEARCH_LIMIT = 500;

function getDefaultLocParam(): Record<string, string> {
  const params: Record<string, string> = {};
  const defaultId = getDefaultLocationId();
  if (defaultId) params.locationId = defaultId;
  return params;
}

export const handlers: ToolHandlerMap = {
  async report_revenue_summary(args) {
    if (!args.startDate) return { content: [{ type: 'text', text: 'Error: startDate is required' }], isError: true };
    if (!args.endDate) return { content: [{ type: 'text', text: 'Error: endDate is required' }], isError: true };

    const start = instant(args.startDate, 'start');
    // This report has always included the supplied final instant or the entire UTC day.
    const end = instant(args.endDate, 'end') - (String(args.endDate).length === 10 ? 1 : 0);
    requireEvidence(start <= end, 'reversed report dates');
    const { rows: allOrders, scannedOrders, truncated } = await orderWindow({ locationId: args.locationId }, true);
    const orders = allOrders.filter(o => {
      requireEvidence(typeof o.deleted === 'boolean', 'unknown order lifecycle');
      if (o.deleted || o.deletedDate) return false;
      if (o.invoicedDate == null) {
        requireEvidence(id(o.status) !== 'Invoice', 'missing invoice date');
        return false;
      }
      const issued = instant(o.invoicedDate);
      return issued >= start && issued <= end;
    });

    // Null-prototype: the keys come from Shopmonkey's own status field, and a
    // value of __proto__ or constructor would otherwise reach Object.prototype.
    const breakdown: Record<string, { count: number; totalCostCents: number }> = Object.create(null);
    let totalCostCents = 0;
    let paidCostCents = 0;

    for (const order of orders) {
      const status = id(order.status);
      const cost = order.totalCostCents;
      requireEvidence(typeof cost === 'number' && Number.isSafeInteger(cost), 'invalid invoice cents');
      const received = order.paidCostCents;
      const balance = order.remainingCostCents;
      requireEvidence(balance == null || (typeof balance === 'number' && Number.isSafeInteger(balance)),
        'invalid outstanding cents');
      // A false paid flag alone cannot distinguish a partial payment from no payment.
      const applied = received ?? (typeof balance === 'number' ? cost - balance : order.paid === true ? cost : undefined);
      requireEvidence(typeof applied === 'number' && Number.isSafeInteger(applied), 'unknown paid amount');
      requireEvidence(balance == null || applied + balance === cost, 'inconsistent invoice amounts');
      totalCostCents += cost;
      paidCostCents += applied;
      requireEvidence([totalCostCents, paidCostCents, totalCostCents - paidCostCents].every(Number.isSafeInteger),
        'unsafe invoice totals');

      if (!breakdown[status]) breakdown[status] = { count: 0, totalCostCents: 0 };
      breakdown[status].count += 1;
      breakdown[status].totalCostCents += cost;
      requireEvidence(Number.isSafeInteger(breakdown[status].totalCostCents), 'unsafe status subtotal');
    }

    const result = {
      period: { startDate: args.startDate, endDate: args.endDate },
      totals: {
        totalCostCents,
        paidCostCents,
        unpaidCostCents: totalCostCents - paidCostCents,
      },
      breakdown,
      count: orders.length,
      scannedOrders,
      truncated,
    };

    return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
  },

  async report_appointment_summary(args) {
    if (!args.startDate) return { content: [{ type: 'text', text: 'Error: startDate is required' }], isError: true };
    if (!args.endDate) return { content: [{ type: 'text', text: 'Error: endDate is required' }], isError: true };

    const params = getDefaultLocParam();
    if (args.locationId !== undefined) params.locationId = String(args.locationId);
    // /appointment/search honours a structured where filter, unlike the flat
    // GET /appointment list, so the date range is applied server-side here.
    const where = {
      startDate: {
        gte: toDateRangeBoundary(String(args.startDate), 'start'),
        lte: toDateRangeBoundary(String(args.endDate), 'end'),
      },
    };
    const found = await shopmonkeyRequest<Appointment[]>('POST', '/appointment/search', { where, limit: SEARCH_LIMIT });
    const truncated = found.length >= SEARCH_LIMIT;

    const locationId = args.locationId !== undefined ? String(args.locationId) : getDefaultLocationId();
    const appointments = locationId ? found.filter(a => a.locationId === locationId) : found;

    // Null-prototype, as above: confirmationStatus is API-supplied.
    const breakdown: Record<string, { count: number }> = Object.create(null);
    breakdown.Confirmed = { count: 0 };
    breakdown.Declined = { count: 0 };
    breakdown.NoResponse = { count: 0 };

    for (const appt of appointments) {
      const status = String(appt.confirmationStatus ?? 'NoResponse');
      if (breakdown[status]) {
        breakdown[status].count += 1;
      } else {
        breakdown[status] = { count: 1 };
      }
    }

    const result = {
      period: { startDate: args.startDate, endDate: args.endDate },
      totals: { count: appointments.length },
      breakdown,
      truncated,
    };

    return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
  },

  async report_open_estimates(args) {
    const location = args.locationId === undefined ? undefined : id(args.locationId);
    // A branch-specific report can reuse one verified scan for board coverage.
    // Do not narrow that request upstream to a single document type.
    const { rows: orders, scannedOrders, truncated } = await orderWindow({
      locationId: location, ...(location ? {} : { status: 'Estimate' }), archived: false,
    }, true);
    const board = location ? activeBoard(orders, location, scannedOrders, truncated) : undefined;
    const now = new Date();
    const openEstimates = orders
      .filter(o => {
        if (o.status !== 'Estimate') return false;
        requireEvidence(typeof o.authorized === 'boolean', 'unknown estimate authorization');
        return o.authorized === false;
      })
      .map(o => {
        const created = o.createdDate ? new Date(String(o.createdDate)) : null;
        const ageInDays = created ? Math.floor((now.getTime() - created.getTime()) / (1000 * 60 * 60 * 24)) : null;
        return { ...o, ageInDays };
      });

    const oldestAgeInDays = openEstimates.reduce((max, o) => {
      const age = o.ageInDays ?? 0;
      return age > max ? age : max;
    }, 0);

    const result = {
      count: openEstimates.length,
      oldestAgeInDays,
      scannedOrders,
      truncated,
      activeBoard: board,
      orders: openEstimates,
    };

    return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
  },
};
