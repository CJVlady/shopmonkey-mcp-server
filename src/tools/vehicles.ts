import type { Tool } from '../types/tools.js';
import { shopmonkeyRequest, shopmonkeyRequestWithMeta, sanitizePathParam, getDefaultLocationId, fetchAllRecordsPost } from '../client.js';
import type { Vehicle } from '../types/shopmonkey.js';
import type { ToolHandlerMap } from '../types/tools.js';
import { pickFields } from '../types/tools.js';

/** Regions the plate validator takes (shopmonkey.dev, Vehicle: Validate License Plate). */
const PLATE_REGIONS = ['US', 'CA', 'MX', 'PR'] as const;

export const definitions: Tool[] = [
  {
    name: 'get_vehicle',
    description: 'Get detailed information about a single vehicle by its ID.',
    inputSchema: { type: 'object' as const, properties: { id: { type: 'string', description: 'The vehicle ID' } }, required: ['id'], additionalProperties: false },
  },
  {
    name: 'create_vehicle',
    description: 'Add a new vehicle to Shopmonkey, optionally linked to a customer.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        customerId: { type: 'string', description: 'Customer ID to associate with the vehicle' },
        year: { type: 'number', description: 'Vehicle model year' },
        make: { type: 'string', description: 'Vehicle make (e.g., Toyota, Ford)' },
        model: { type: 'string', description: 'Vehicle model (e.g., Camry, F-150)' },
        vin: { type: 'string', description: 'Vehicle Identification Number' },
        licensePlate: { type: 'string', description: 'License plate number' },
        color: { type: 'string', description: 'Vehicle color' },
        mileage: { type: 'number', description: 'Current mileage' },
        unit: { type: 'string', description: 'Unit / stock number (for our own cars: the dealership stock number)' },
        submodel: { type: 'string', description: 'Trim, e.g. Touring, SE, xDrive' },
        engine: { type: 'string', description: 'Engine as written by Shopmonkey, e.g. 3.0L L6 DOHC (N52B30A)' },
        transmission: { type: 'string', enum: ['Automatic', 'Manual', 'AutomaticCVT', 'AutomaticDualClutch'], description: 'Transmission type' },
        drivetype: { type: 'string', description: 'Drive type, e.g. FWD, RWD, AWD, 4WD' },
        bodyStyle: { type: 'string', description: 'Body style, e.g. Sedan, SUV' },
        licensePlateState: { type: 'string', description: 'Plate state or province, e.g. IL' },
        note: { type: 'string', description: 'Note kept on the vehicle record' },
        name: { type: 'string', description: 'Custom vehicle name' },
        externalId: { type: 'string', description: 'ID of this vehicle in another system (e.g. DexDMS)' },
        mileageUnit: { type: 'string', enum: ['Mile', 'Kilometer'], description: 'Unit of the mileage' },
        locationId: { type: 'string', description: 'Location ID. Defaults to SHOPMONKEY_LOCATION_ID env var if set.' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'update_vehicle',
    description: 'Update an existing vehicle\'s information (including its unit / stock number, trim and engine). The answer lists which fields Shopmonkey stored (applied) and which it did not (ignored).',
    inputSchema: {
      type: 'object' as const,
      properties: {
        id: { type: 'string', description: 'The vehicle ID to update' },
        customerId: { type: 'string', description: 'Customer ID to associate with the vehicle' },
        year: { type: 'number', description: 'Vehicle model year' },
        make: { type: 'string', description: 'Vehicle make' },
        model: { type: 'string', description: 'Vehicle model' },
        vin: { type: 'string', description: 'Vehicle Identification Number' },
        licensePlate: { type: 'string', description: 'License plate number' },
        color: { type: 'string', description: 'Vehicle color' },
        mileage: { type: 'number', description: 'Current mileage' },
        unit: { type: 'string', description: 'Unit / stock number (for our own cars: the dealership stock number)' },
        submodel: { type: 'string', description: 'Trim, e.g. Touring, SE, xDrive' },
        engine: { type: 'string', description: 'Engine as written by Shopmonkey, e.g. 3.0L L6 DOHC (N52B30A)' },
        transmission: { type: 'string', enum: ['Automatic', 'Manual', 'AutomaticCVT', 'AutomaticDualClutch'], description: 'Transmission type' },
        drivetype: { type: 'string', description: 'Drive type, e.g. FWD, RWD, AWD, 4WD' },
        bodyStyle: { type: 'string', description: 'Body style, e.g. Sedan, SUV' },
        licensePlateState: { type: 'string', description: 'Plate state or province, e.g. IL' },
        note: { type: 'string', description: 'Note kept on the vehicle record' },
        name: { type: 'string', description: 'Custom vehicle name' },
        externalId: { type: 'string', description: 'ID of this vehicle in another system (e.g. DexDMS)' },
        mileageUnit: { type: 'string', enum: ['Mile', 'Kilometer'], description: 'Unit of the mileage' },
      },
      required: ['id'],
      additionalProperties: false,
    },
  },
  {
    name: 'list_vehicles_for_customer',
    description: 'List all vehicles associated with a specific customer.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        customerId: { type: 'string', description: 'The customer ID whose vehicles to list' },
        limit: { type: 'number', description: 'Maximum number of results to return (default: 25)' },
        skip: { type: 'number', description: 'Number of records to skip for pagination (default: 0)' },
      },
      required: ['customerId'],
      additionalProperties: false,
    },
  },
  {
    name: 'search_vehicles',
    description: 'Find vehicles already in this shop by VIN (all 17 characters, or at least the last 6), unit / stock number, '
      + 'license plate, or text such as "2008 bmw 528i" (matched against year, make, model and trim in any order). '
      + 'Searches Shopmonkey\'s vehicle list with only the filters it applies and drops any row that does not match, so an '
      + 'empty answer means no such vehicle (unless truncated is true). Answers compact rows with the owner and order count; '
      + 'use get_vehicle for the full record and list_vehicle_orders for its orders. lookup_vehicle_by_vin only validates a VIN.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        vin: { type: 'string', description: 'Full VIN, or at least its last 6 characters' },
        unit: { type: 'string', description: 'Exact unit / stock number, e.g. 6255' },
        licensePlate: { type: 'string', description: 'License plate, or part of it' },
        text: { type: 'string', description: 'Year, make, model or trim words in any order, e.g. "2008 bmw 528i"' },
        includeDeleted: { type: 'boolean', description: 'Also return vehicles deleted in Shopmonkey (default false)' },
        limit: { type: 'integer', minimum: 1, maximum: 50, description: 'Most rows to return (default 10)' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'lookup_vehicle_by_vin',
    description: 'Check a VIN with Shopmonkey\'s VIN validator (GET /vehicle/vin/:vin). Shopmonkey answers success (accepted, usually with no vehicle record) or an error; it does not search the shop\'s vehicles.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        vin: { type: 'string', description: 'The Vehicle Identification Number to look up' },
      },
      required: ['vin'],
      additionalProperties: false,
    },
  },
  {
    name: 'lookup_vehicle_by_plate',
    description: 'Check a license plate with Shopmonkey\'s plate validator (GET /vehicle/license_plate/:region/:plate). Shopmonkey answers success (accepted, with no vehicle record) or an error; it does not search the shop\'s vehicles.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        region: { type: 'string', enum: [...PLATE_REGIONS], description: 'Country: US, CA, MX or PR' },
        plate: { type: 'string', description: 'License plate number' },
      },
      required: ['region', 'plate'],
      additionalProperties: false,
    },
  },
  {
    name: 'list_vehicle_owners',
    description: 'List all customers who own or are associated with a specific vehicle.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        vehicleId: { type: 'string', description: 'The vehicle ID to list owners for' },
      },
      required: ['vehicleId'],
      additionalProperties: false,
    },
  },
];

const ALLOWED_FIELDS = ['customerId', 'year', 'make', 'model', 'vin', 'licensePlate', 'color', 'mileage',
  'unit', 'submodel', 'engine', 'transmission', 'drivetype', 'bodyStyle', 'licensePlateState', 'note', 'name',
  'externalId', 'mileageUnit'];

/** The fields a vehicle write sent that Shopmonkey's answer does not carry back as sent. */
function vehicleDiff(sent: Record<string, unknown>, stored: Record<string, unknown> | null) {
  const applied: string[] = [];
  const ignored: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(sent)) {
    // mileage is kept in the mileage log, customerId in the owner list: neither comes back on the record itself.
    if (key === 'mileage' || key === 'customerId' || key === 'locationId') continue;
    if (stored && stored[key] === value) applied.push(key);
    else ignored[key] = { requested: value, stored: stored?.[key] ?? null };
  }
  return { applied, ignored };
}


/** How many search rows search_vehicles reads before it stops (3 pages of 100). */
const SEARCH_SCAN = 300;

type Row = Record<string, unknown>;
const lower = (v: unknown) => (typeof v === 'string' ? v.toLowerCase() : '');
const squash = (v: unknown) => (typeof v === 'string' ? v.toUpperCase().replace(/[\s-]/g, '') : '');

/**
 * The where clause for POST /vehicle/search. Checked live 2026-12-19: an exact value and {"contains": "..."} are applied,
 * contains is case-sensitive, and an operator Shopmonkey does not know (e.g. "like") is silently dropped, which returns
 * every vehicle in the shop. So only those two forms are sent, and every row is checked again here.
 */
export function vehicleSearch(args: Record<string, unknown>): { where: Row; tokens: string[] } | { error: string } {
  const where: Row = {};
  const vin = squash(args.vin);
  if (args.vin !== undefined) {
    if (!/^[A-HJ-NPR-Z0-9]{6,17}$/.test(vin)) return { error: 'vin must be 6 to 17 letters and digits (no I, O or Q)' };
    where.vin = vin.length === 17 ? vin : { contains: vin };
  }
  if (args.unit !== undefined) {
    const unit = String(args.unit).trim();
    if (!unit) return { error: 'unit is empty' };
    where.unit = unit;
  }
  let plate = '';
  if (args.licensePlate !== undefined) {
    plate = squash(args.licensePlate);
    if (plate.length < 2) return { error: 'licensePlate needs at least 2 letters or digits' };
  }
  const tokens = args.text === undefined ? [] : lower(String(args.text)).split(/\s+/).filter(Boolean);
  if (args.text !== undefined && tokens.length === 0) return { error: 'text is empty' };
  // computed_ymm is "2017 honda cr-v touring": lower case, so a lower-cased word matches. The longest word filters at
  // Shopmonkey; every word is checked on each row below, in any order.
  if (tokens.length) where.computed_ymm = { contains: [...tokens].sort((a, b) => b.length - a.length)[0] };
  if (!Object.keys(where).length && !plate) return { error: 'give at least one of vin, unit, licensePlate or text' };
  // A plate with another filter is checked here only. A plate alone needs a candidate filter that cannot miss a plate
  // stored with other spacing, dashes or case: the last 3 characters of its longest digit run (else letter run).
  if (!Object.keys(where).length) where.licensePlate = { contains: plateProbe(plate), mode: 'insensitive' };
  return { where, tokens };
}

/**
 * A piece of a normalized plate that every stored form of it contains: digits have no case, and 3 characters of one
 * run are rarely split by a space or dash. Letters are sent upper case (most plates are stored that way).
 */
export function plateProbe(plate: string): string {
  const runs = (re: RegExp) => (plate.match(re) ?? []).sort((a, b) => b.length - a.length);
  const run = runs(/[0-9]+/g)[0] ?? runs(/[A-Z]+/g)[0] ?? plate;
  return run.slice(-3);
}

/** Whether a search row really matches what was asked (a dropped filter would otherwise pass every vehicle). */
export function vehicleMatches(row: Row, args: Record<string, unknown>, tokens: string[]): boolean {
  if (args.vin !== undefined) {
    const want = squash(args.vin);
    const have = squash(row.vin);
    if (want.length === 17 ? have !== want : !have.includes(want)) return false;
  }
  if (args.unit !== undefined && String(row.unit ?? '').trim() !== String(args.unit).trim()) return false;
  if (args.licensePlate !== undefined && !squash(row.licensePlate).includes(squash(args.licensePlate))) return false;
  if (tokens.length) {
    const ymm = lower(row.computed_ymm) || lower([row.year, row.make, row.model, row.submodel].filter(Boolean).join(' '));
    if (!tokens.every(t => ymm.includes(t))) return false;
  }
  return true;
}

/**
 * A vehicle from another company, or one not linked to the configured location (vehicles carry a locationIds list, and
 * one shared by several locations stays). The where clause is left alone: how Shopmonkey filters a list field is not
 * known, and a dropped filter would pass everything.
 */
export function outsideScope(r: Row): boolean {
  const company = process.env.SHOPMONKEY_COMPANY_ID || undefined;
  const location = process.env.SHOPMONKEY_LOCATION_ID || undefined;
  if (company && typeof r.companyId === 'string' && r.companyId !== company) return true;
  if (!location) return false;
  if (typeof r.locationId === 'string' && r.locationId !== location) return true;
  return Array.isArray(r.locationIds) && !r.locationIds.includes(location);
}

function vehicleRow(r: Row): Row {
  const out: Row = {
    id: r.id, year: r.year, make: r.make, model: r.model, submodel: r.submodel ?? null, engine: r.engine ?? null,
    vin: r.vin ?? null, unit: r.unit ?? null, licensePlate: r.licensePlate ?? null,
    owner: r.currentOwnerName ?? (Array.isArray(r.owners) ? r.owners[0] ?? null : null),
    ownerCount: r.ownerCount ?? null, orderCount: r.orderCount ?? null, lastServicedDate: r.lastServicedDate ?? null,
  };
  if (r.deleted === true) out.deleted = true;
  return out;
}

export const handlers: ToolHandlerMap = {
  async get_vehicle(args) {
    if (!args.id) return { content: [{ type: 'text', text: 'Error: id is required' }], isError: true };
    const data = await shopmonkeyRequest<Vehicle>('GET', `/vehicle/${sanitizePathParam(String(args.id))}`);
    return { content: [{ type: 'text', text: JSON.stringify(data) }] };
  },

  async create_vehicle(args) {
    const body = pickFields(args, [...ALLOWED_FIELDS, 'locationId']);
    if (!body.locationId) {
      const defaultId = getDefaultLocationId();
      if (defaultId) body.locationId = defaultId;
    }
    const data = await shopmonkeyRequest<Vehicle>('POST', '/vehicle', body);
    return { content: [{ type: 'text', text: JSON.stringify(data) }] };
  },

  async update_vehicle(args) {
    if (!args.id) return { content: [{ type: 'text', text: 'Error: id is required' }], isError: true };
    const body = pickFields(args, ALLOWED_FIELDS);
    if (Object.keys(body).length === 0) {
      return { content: [{ type: 'text', text: 'Error: nothing to update — pass at least one field' }], isError: true };
    }
    const data = await shopmonkeyRequest<Vehicle>('PUT', `/vehicle/${sanitizePathParam(String(args.id))}`, body);
    const stored = data && typeof data === 'object' ? data as unknown as Record<string, unknown> : null;
    const { applied, ignored } = vehicleDiff(body, stored);
    const ignoredKeys = Object.keys(ignored);
    return { content: [{ type: 'text', text: JSON.stringify({
      id: args.id, applied, ...(ignoredKeys.length ? { ignored } : {}), allApplied: ignoredKeys.length === 0, vehicle: data,
    }) }] };
  },

  async list_vehicles_for_customer(args) {
    if (!args.customerId) return { content: [{ type: 'text', text: 'Error: customerId is required' }], isError: true };
    const params: Record<string, string> = {};
    if (args.limit !== undefined) params.limit = String(args.limit);
    if (args.skip !== undefined) params.skip = String(args.skip);
    const data = await shopmonkeyRequest<Vehicle[]>('GET', `/customer/${sanitizePathParam(String(args.customerId))}/vehicle`, undefined, params);
    return { content: [{ type: 'text', text: JSON.stringify(data) }] };
  },

  async search_vehicles(args) {
    const built = vehicleSearch(args);
    if ('error' in built) return { content: [{ type: 'text', text: `Error: ${built.error}` }], isError: true };
    const limit = args.limit === undefined ? 10 : Math.trunc(Number(args.limit));
    if (!(limit >= 1 && limit <= 50)) return { content: [{ type: 'text', text: 'Error: limit must be 1 to 50' }], isError: true };
    const { records, truncated } = await fetchAllRecordsPost<Row>('/vehicle/search', { where: built.where }, { maxRecords: SEARCH_SCAN });
    let unmatched = 0, foreign = 0, deleted = 0;
    const hits: Row[] = [];
    for (const r of records) {
      if (outsideScope(r)) { foreign++; continue; }
      if (!vehicleMatches(r, args, built.tokens)) { unmatched++; continue; }
      if (r.deleted === true && args.includeDeleted !== true) { deleted++; continue; }
      hits.push(vehicleRow(r));
    }
    const answer: Row = {
      found: hits.length, returned: Math.min(hits.length, limit), scanned: records.length,
      truncated: truncated || hits.length > limit,
      vehicles: hits.slice(0, limit),
    };
    if (deleted) answer.deletedHidden = deleted;
    if (foreign) answer.foreignWithheld = foreign;
    if (unmatched) {
      answer.unmatchedDropped = unmatched;
      // Rows that miss what was asked mean Shopmonkey did not apply a filter: say so rather than trust an empty answer.
      if (!built.tokens.length && args.licensePlate === undefined) {
        answer.warning = 'Shopmonkey returned vehicles that do not match the filter, so it may no longer apply it; an empty result is not proof.';
      }
    }
    if (truncated && hits.length === 0) {
      answer.warning = `Read the first ${SEARCH_SCAN} candidates without a match; narrow the search (a longer VIN, the unit, or more words).`;
    }
    return { content: [{ type: 'text', text: JSON.stringify(answer) }] };
  },

  async lookup_vehicle_by_vin(args) {
    if (!args.vin) return { content: [{ type: 'text', text: 'Error: vin is required' }], isError: true };
    const { data } = await shopmonkeyRequestWithMeta<Vehicle | null>('GET', `/vehicle/vin/${sanitizePathParam(String(args.vin))}`, undefined, undefined, { emptyReadIsAnswer: true });
    const answer = data ?? { vin: String(args.vin), accepted: true, note: 'Shopmonkey\'s VIN validator answered success and returned no vehicle record.' };
    return { content: [{ type: 'text', text: JSON.stringify(answer) }] };
  },

  async lookup_vehicle_by_plate(args) {
    if (!args.region) return { content: [{ type: 'text', text: 'Error: region is required' }], isError: true };
    if (!args.plate) return { content: [{ type: 'text', text: 'Error: plate is required' }], isError: true };
    const region = String(args.region).trim().toUpperCase().split('-')[0];
    if (!(PLATE_REGIONS as readonly string[]).includes(region)) {
      return { content: [{ type: 'text', text: `Error: region must be one of ${PLATE_REGIONS.join(', ')}` }], isError: true };
    }
    const plate = String(args.plate);
    const { data } = await shopmonkeyRequestWithMeta<Vehicle | null>('GET', `/vehicle/license_plate/${region}/${sanitizePathParam(plate)}`, undefined, undefined, { emptyReadIsAnswer: true });
    const answer = data ?? { region, plate, accepted: true, note: 'Shopmonkey\'s plate validator answered success and returned no vehicle record.' };
    return { content: [{ type: 'text', text: JSON.stringify(answer) }] };
  },

  async list_vehicle_owners(args) {
    if (!args.vehicleId) return { content: [{ type: 'text', text: 'Error: vehicleId is required' }], isError: true };
    const data = await shopmonkeyRequest<unknown[]>('GET', `/vehicle/${sanitizePathParam(String(args.vehicleId))}/owners`);
    return { content: [{ type: 'text', text: JSON.stringify(data) }] };
  },
};
