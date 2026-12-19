# Limitations

This document lists operations the Shopmonkey MCP server does **not** support, or supports only with caveats, with rationale and workarounds.

**On the word "verified."** No Shopmonkey API key has been available to this
project. Everything below is either read off the [Shopmonkey REST API v3
documentation](https://shopmonkey.dev/overview) or reported by an operator
running a fork against a live shop — the two are distinguished per entry. No
endpoint here has been executed by the maintainers. See
[API-PROVENANCE.md](./API-PROVENANCE.md) for how that assumption produced real
bugs in v1.0.0.

## HTTP Transport Notes

### Transport Instance Lifetime

`StreamableHTTPServerTransport` must be instantiated **per request** in stateless mode (`sessionIdGenerator: undefined`). A shared instance is exhausted after the first request — all subsequent requests return 500 with no server-side error output. The `src/http.ts` handler creates a fresh transport and MCP server for each incoming request to avoid this.

Both must then be **closed** when the response ends. Creating them per request without closing leaks a transport and a full tool registry per request for the life of the process — an unbounded leak on a long-running deployment. `src/http.ts` closes both on response `close`.

### Plaintext HTTP is intentional

`src/http.ts` uses `node:http`, not `node:https`, and a SAST scan will flag it as
cleartext transmission. That is correct as written: this process is designed to
run behind a TLS-terminating proxy — Railway's edge, or the `mcp-auth-proxy`
service in `proxy/` — which is where certificates live. Terminating TLS a second
time inside the process would add nothing.

The consequence is that **the server must not be exposed directly to the
internet.** If you run it outside that arrangement, put it behind a reverse proxy
that terminates TLS, and set `MCP_AUTH_TOKEN` so the bearer check is active.

### MCP conformance and OAuth choices

The official conformance suite passes everything this server offers: initialize, ping, tools/list, resources/list,
prompts/list and the DNS-rebinding check. tools-call-simple-text and tools-call-error also pass, but only because the
suite's fixture tools do not exist here and the "Unknown tool" error text is all they check. The rest fail by design (`conformance-baseline.yml`):
no logging, completions, resource subscriptions, progress or sampling; stateless, so no resumable SSE sessions; and
scenarios that call the suite's own fixture tools, prompts and resources by name.

OAuth: PKCE S256 only, exact redirect URI match, tokens bound to `EXTERNAL_URL` as audience, refresh tokens rotate and
cannot be replayed, and the authorization answer carries `iss` (RFC 9207). Two optional features are left out on
purpose:
- **Client ID metadata documents** (`client_id` as a URL). Dynamic registration covers Claude and ChatGPT; CIMD would
  make the server fetch a client-chosen URL, which needs an SSRF-safe fetcher for no gain here.
- **Cache hints** on tools/list. The default (no caching, private) stays: the tool list changes with each release, and
  claude.ai already keeps a connector's tool list for the life of a chat.

## Unsupported Operations

### Order Deletion — soft delete only

**Status:** Available through `execute_api_write`
**Detail:** There is no `DELETE /v3/order/:id`. The reference documents a soft delete instead: `PATCH /v3/order/:id/delete` (and `/undelete` to restore), with optional `reason` and `deleteAppointments` body fields. Call it with `execute_api_write`, routeId `"PATCH /order/:id/:action"`.

### `create_order` — Order Creation (Documented, unexecuted)

**Status:** Included; endpoint now documented, still not executed by us
**History:** Through v1.0.0 this was flagged as resting on an endpoint absent from the public documentation. That was accurate at the time. Shopmonkey has since published `POST /order` with an `OrderInput` body schema, so the endpoint itself is no longer in question — only our lack of a live test is. See [API-PROVENANCE.md](./API-PROVENANCE.md).
**Risk:** Body schema is taken from the published `OrderInput` shape and has not been exercised against a live account.

### Flat Customer Listing

**Status:** Not available — by API design
**Reason:** Shopmonkey does not expose `GET /v3/customer` (flat list). Customers are searched, not enumerated. This is an intentional API design choice.
**Alternative:** Use `search_customers` (full-body search), `search_customers_by_email`, or `search_customers_by_phone`. These tools cover all practical customer lookup scenarios.

### Flat Vehicle Listing

**Status:** Not available — by API design
**Reason:** Shopmonkey does not expose `GET /v3/vehicle` (flat list). Vehicles are queried through customer relationships, orders or the vehicle id (the VIN and plate routes only validate a value; they do not search vehicles).
**Alternative:** Use `list_vehicles_for_customer` (by customer ID), `GET /vehicle/:id`, or the vehicle on an order.

### Customer Email & Phone — Sub-resource Operations

**Status:** Available
**Detail:** Email and phone are sub-resources. Use `add_customer_email`, `update_customer_email`, `remove_customer_email`, `update_customer_phone` and `remove_customer_phone`. The reference documents update and delete for phone numbers but no route that adds one.

### Order report coverage

The connector reads up to 101 pages of at most 100 orders per report. It advances by the actual number of rows received. A short page can reflect a provider limit. A complete scan requires an empty page or consistent final metadata with the matching count. Contradictions, repeated IDs and partial responses cause errors.

Check both `scannedOrders` and `truncated` on `report_revenue_summary` and `report_open_estimates`. A truncated report contains observations only. Even a complete API scan cannot rule out concurrent edits or restricted visibility. For consequential decisions compare stable IDs and revisions with a native export.

The revenue report groups by the invoice date and reads current applied amounts. An invoice can be partially paid. The report cannot establish cash received during the period. The estimate report includes active, explicitly unauthorized estimates and excludes archived or deleted records.

### Reading the active board in one client call

Pass a confirmed `locationId` to `report_open_estimates`. The result keeps the unauthorized estimates under `orders`. The separate `activeBoard` uses the same scan across all active document types. Omit the location to request the original estimate report alone. This reduces client calls. The provider still bills or limits the underlying pages according to the account.

Use `fields` to interpret each tuple in `rows`. Check the scope, observed count, unique IDs, stage map and `unmapped`. Compare two successful reads of the same scope before relying on stable membership. The digest includes the routing fields and order revisions. A truncated result has no digest. Equal digests cannot establish line-level stability, an independent denominator or work approval. Refresh changed orders by their native IDs.

### Data Streaming / Enterprise APIs

**Status:** Not available
**Reason:** Shopmonkey's Data Streaming and Enterprise APIs require an Enterprise-tier subscription. These are not accessible with Standard or Premium API keys.
**Impact:** Real-time data feeds and bulk export capabilities are not available through the MCP server.
**Workaround:** Page the list endpoints for periodic data pulls and filter client-side — date filters are not applied server-side (see below). For real-time notifications, use webhooks.

### Live acceptance

The runs against the Northwest Motors account are in [LIVE-ACCEPTANCE.md](./LIVE-ACCEPTANCE.md): the first, on
Dec 14, answered every documented read route and passed 49 write routes on test records; the latest, run 10 on 4.2.0
(Dec 14, 10:11 to 10:18 PM CT), passed 62 of 62 write steps through the deployed server, purchase-order receiving and
part and core returns included, and removed every test record. In that account, shared inventory,
inventory transfers and TPI scans are off, so their routes answer with a coded refusal;
`GET /message_template/:id` answers 404 for listed ids, and `GET /workflow/core_charge` fails at Shopmonkey:
unfiltered it times out and every filter key is refused (run 5, 2026-12-15).

### Request bodies: documented, checked, partly executed live

Since v3.0.0 every documented route has a tool path (see [CAPABILITIES.md](./CAPABILITIES.md#full-api-coverage-4-tools)).
Requests through the catalog and workflow tools are checked against the path parameters, query parameters and
**top-level** body fields Shopmonkey publishes: undocumented fields, missing required fields, wrong types and
values outside a documented list are refused before the request is sent. Not checked: fields inside nested
objects, the required flags of the one route whose docs merge several body shapes (`POST /order/:orderId/service`),
and the legacy tools, which pick their own fields. 49 write routes passed live; the rest have fixture tests only. The
read-only live check runs inside the deployed service with `railway ssh` (the container already has the key, `dist/` and `scripts/`), then `node scripts/live-smoke.mjs`. Not `railway run` or `railway shell`: those copy the key into a process on your own machine; the key never goes into GitHub.

Shopmonkey publishes a JSON body without its field list for 12 routes (a union or array schema). For these the
body is passed through unchecked:

`POST /canned_service`, `POST /integration/payment/manual/charge`, `POST /integration/payment/manual/charge/bulk/async`,
`POST /inventory_transfer/:transferId/bulk`, `PUT /inventory_transfer/:transferId/bulk`,
`POST /inventory_transfer/:transferId/items`, `PUT /inventory_transfer/:transferId/items`,
`PUT /line_item_assignment/bulk`, `PUT /order/:orderId/part_bulk`, `PUT /order/:orderId/tire_bulk`,
`PUT /role_notification_config`, `PUT /user/:id/notification_config`.

`create_payment` sends `orderId`, `amountCents`, `paymentType`, `recordedDate`, `note` and `provider: "Manual"`.
The live run confirmed that body (a 1-cent payment was recorded and deleted); without `provider` the API refuses
it with 400.

### Routes outside the published reference

Two legacy tools call routes the reference does not list: `list_locations` (`GET /location`) and `list_webhooks`
(`GET /webhook`). Both answered normally in the live run of 2026-12-14. A test scans the literal paths in `src/tools/` and the scoped read
table and fails on any other undocumented route; a path assembled some other way would not be seen by it.

### The web app's own routes (census)

The 669 app-only routes in `src/catalog/webapp-census.generated.ts` come from reading the web app's code, not from a
published contract, so the server cannot check their query keys or body fields: it passes them through as given and
gates every write behind `confirm: true`. A route answering `Route ... not found` with the API key means Shopmonkey
serves it only to a signed-in web session; the live probe records which ones (`live` in `get_api_route`). The census
infers the method for 357 routes from the app's entity factories (`certainty: medium`); the order and canned-service
line routes were expanded to the five line types from the published routes. A new app build can add, rename or
drop routes: `webapp-drift.yml` opens an issue when the paths change, and `scripts/webapp-census` regenerates the list.
The customer portal is recognized by its path: any segment that is `shared`, ends in `_shared` or starts with `shared_`
is refused. Until 4.1.0 the last form was missed, so five portal routes (`/shared_appointment/...`,
`/shared_canned_service/bookable`, `/integration/shared_payment/...`) were usable; a new portal route under another name
would still need the census rule to learn it.

### Routes refused to the key: plan features, not key scope

84 web-app census routes answer 403 to the API key (`refused-to-key`). On 2026-12-15 the owner's own admin session
in the Shopmonkey app was sent 34 of their reads: 33 answered the same `403 API-472811 Forbidden: Access denied to this
resource` (marketing campaigns and coupons, SMS opt-in blasts, phone calls, chatbot and concierge settings, MOTOR
diagrams and labor data, multi-shop HQ, review requests, oil-sticker presets, saved queries), so they are features the
shop's Shopmonkey plan does not include. Only `GET /report/dynamic/all` answered the app session (200) and not the key.
Shopmonkey keys carry the permissions of the user who creates them, only admins can create them, and all six keys on
the account were created by the owner's admin user: a new key opens nothing more. Opening these needs a higher
Shopmonkey plan or add-on, not a key. The other 50 refused-to-key routes (writes and routes that need an id) were not
tried with the app session.

### Hints, prompts and instructions are advice

Tool hints (`readOnlyHint`, `destructiveHint`, `idempotentHint`, `openWorldHint`), the server instructions and the five
prompts tell the client model how to behave; the server does not rely on them. What it enforces is unchanged: the write
switch, the argument check, the confirm gates, never-routes and scope. A prompt says "read only", but a model that ignores
it can still call any listed tool, under those same gates. `lookup_vehicle_by_vin` and `lookup_vehicle_by_plate` call GET
validators yet are classed as writes by their names (hidden while writes are off), so their `readOnlyHint` is false.

### Receiving purchase orders and running returns (web-app routes, run live on test records)

Shopmonkey publishes no route for either. Since 4.2.0 the MCP sends what the web app sends (build 8fd85031, read from
its code; the findings are summarised in the CHANGELOG):

- **Receiving.** `receive_purchase_order` reads the PO, sets `receivedQuantity` (the total received, not the change)
  on the named lines and saves the PO form whole with `PUT /purchase_order/:id`, as the app's Save does. Every other
  value goes back as read; `externalNumber` is never sent (the app fills it from the shown number, and any other
  value renames the PO) and a field that reads null is left out, which a PUT keeps. The status follows the app's
  rule: everything received is Fulfilled, otherwise Received. A partial receive is a line with less received than
  ordered. Refused before anything is written: unknown or cancelled lines, more than ordered, a lower received
  quantity than before (stock may already be used), cancelled POs and provider drafts not yet placed (PartsTech,
  Nexpart...). A manual draft can be received only in full, straight to Fulfilled, as the app's status menu does; a
  partial receive on a draft is refused. Cancelled lines count as zero in the Fulfilled check. `dryRun: true` returns
  the exact body and the PO's `updatedDate` and sends nothing. The tool compares Shopmonkey's answer with what it sent
  and with the PO as read (quantities, status, number, note, invoice number, vendor, unnamed lines) and reports
  `verified` and any `differences`, because Shopmonkey ignores what it does not take without an error.
- **Returns.** `create_part_return` starts a part or core return from an order line (`POST /part_return` with
  `partId`, `partReturnPartType: PartReturn`, `returnType` PartReturn or CoreReturn), after reading the line: the
  quantity cannot exceed it and the line needs a vendor or a PO link. The body has no vendor: Shopmonkey takes the
  return's vendor from the line's own vendor only, so a line with just a PO link gets a return with no vendor (run 10);
  the tool warns when that will happen, and since 4.5.2 the return's note names the vendor, PO, vendor order, credit and
  invoice (taken from the PO), so pickup lists and credits can still be grouped by vendor; the line's vendor should
  still be set when the return screen itself must show it. A part return is worth the line cost times the quantity unless
  `amountCents` is given; a core return needs `amountCents`. `update_part_return` moves it to Returned and Refunded
  with the credit memo number and method; `delete_part_return` removes it (`confirm: true`). Returns from a PO line or
  from stock go through `execute_api_write` with `POST /part_return` and its field list.
- **Draft POs.** `POST /purchase_order` creates a manual draft (vendor, order, note, lines). It places nothing with a
  vendor, so it needs no `confirm`, like the shop's own rule for draft POs.

Still not possible through the MCP: placing an order with a vendor (PartsTech, Nexpart, RepairLink, Turn14 routes stay
behind `confirm: true` as census writes and are not exercised), cancelling or re-quantifying PO lines, lowering a
received quantity, changing a PO's status other than by receiving, and relinking PO lines (`PUT
/purchase_order/:id/link`, a census write). Receiving a line linked to inventory raises stock and its cost, as in the
app (Shopmonkey moves inventory cost with received quantities since September 2026); the tool reads each linked
inventory record before and after the save and reports `verified: false` unless the quantity rose by exactly what was
received; a stock read that fails does not stop the receive and leaves `verified` false. Not yet seen live on an
inventory-linked line: the PO read back after the first real receive (9421, 2026-12-14) had a tire line with no
inventory link. The accounting sync the app may start after a save (QuickBooks, BackOffice) is not started by the tool. Two saves
at once lose one: Shopmonkey offers no conditional PUT, so a change made in the app between the tool's read and its
write is overwritten for the fields the tool sends. Pass `expectedUpdatedDate` (from a dry run or a read) to have the
tool refuse when the PO changed since; the window that remains is the moment between its own read and write. Run 10
(Dec 14, 10:11 to 10:18 PM CT) ran them on test records: a draft PO created, received in full (Fulfilled, number,
note and vendor unchanged) and deleted, and a part return and a core return taken to Refunded and deleted. They have
not yet been used on the shop's own purchase orders or returns.

### Confirmation and scope on the catalog tools

With writes enabled, the catalog and workflow tools need `confirm: true` for deletions (DELETE routes and
`/:action` soft deletes with `delete`), payments and refunds, payment types and terms, statements, customer
messages, every appointment create or change (Shopmonkey does not document whether it texts or emails the
customer when the notify flags are left out), webhook registrations (they send shop events to an outside URL),
user and role changes, and every web-app write from the census.
The legacy `create_payment`, `create_appointment`, `update_appointment`, `create_webhook`, `update_webhook`,
`delete_webhook`, `delete_canned_service` and `remove_canned_service_*` tools need it too. One payment needs no approval: `record_internal_payment` settles the
shop's own invoice (customer = `SHOPMONKEY_HOUSE_CUSTOMER_ID`), whole balance only; a wrong one is taken back with
`delete_payment`, which does need it. An agent can change an order's customer without approval, so a deliberate chain
(customer changed to the shop, payment, customer changed back) would get past it; each step is in the write journal. A delete that answers
`{ success: true }` without data is reported as done; it is not read back. `confirm` is set by the
calling model: it is a deliberate second step after asking the owner, not proof that the owner approved.

Nested body fields are not checked. Shopmonkey documents them only for the `where` and `orderBy` filters of five
search routes, and those filters accept operators (`gte`, `lte`, ...) the field lists do not show; `get_api_route`
still returns them for reference.

When `SHOPMONKEY_COMPANY_ID` or `SHOPMONKEY_LOCATION_ID` is set, the catalog and workflow tools check every
returned record and the lines embedded in it. A list keeps its in-scope rows and reports `scope.withheldRows`; a
single record from another company or location is refused; a write is never hidden (the change already happened)
but carries a `scopeWarning`. Records without `companyId`/`locationId` are not judged, and no location filter is
added to the request: pass one in `query` or `body` where the route documents it. Set both variables in production;
without them `get_api_data` reads every company, location and account setting the key can see.

### Keeping up with the reference

`.github/workflows/api-drift.yml` compares shopmonkey.dev with the committed catalog every Monday and fails
when routes, parameters or body fields change. `npm run catalog:update` regenerates the catalog.

## Undocumented API Behaviour

These are not design decisions on our side. They are ways the live API differs
from what its documentation says, found by operators running forks of this
server against real shops. None of them surface an error — each one silently
returns plausible, wrong data, which is what makes them worth writing down.

### Date filters are silently ignored on flat list endpoints

**Status:** Worked around
**Applies to:** `GET /order`, `GET /appointment`, and by extension anything built on them
**Behaviour:** These endpoints accept `startDate`/`endDate` query params, and accept a Mongo-style `where` JSON param, and apply neither. The server returns its default batch and reports success. The documentation describes `where` as "an object to use for filtering the results."
**Found by:** [Andy Kimberle](https://github.com/AndyKimberle/shopmonkey-mcp-server), in production
**Workaround, as implemented:**
- Appointments use `POST /appointment/search`, whose structured `where.startDate.gte/.lte` filter **is** applied server-side. `list_appointments` routes through it automatically when given a date, and `report_appointment_summary` always uses it.
- Both order reports validate and filter paged responses locally. Use explicit UTC offsets to define local reporting boundaries.

### List endpoints return unstable result sets

**Status:** Worked around
**Applies to:** flat list endpoints generally; confirmed on `GET /appointment` and `GET /order`
**Behaviour:** Identical requests seconds apart return different — sometimes non-overlapping — subsets of the same data. A record present in one response can be entirely absent from the next. There is no stable sort, so any single capped fetch samples an arbitrary window. On a shop with 2000+ orders this produced three different totals from three identical revenue queries.
**Found by:** [Andy Kimberle](https://github.com/AndyKimberle/shopmonkey-mcp-server), in production
Filtered order queries scan first and then apply the requested page in ID order. Raw location-only reads retain provider page boundaries. Compare ID sets across two independent reads if the order list changes during a scan.

### Unknown body fields are accepted, ignored, and answered with 200

**Status:** Fixed for every canned-service line item (v3.0.0); catalog tools refuse undocumented top-level fields
**Behaviour:** Shopmonkey does not reject unrecognised keys in a request body. It
drops them, applies its own defaults for the fields you meant to set, and returns
HTTP 200. A write that sets nothing is indistinguishable from a write that worked.
**Found by:** [audioedgeaz](https://github.com/AbbottDevelopments/shopmonkey-mcp-server/issues/1), against a live account

This is the most dangerous behaviour on this page, because it corrupts data
rather than failing. Through v1.0.0 every canned-service line item was written
through one shared field allowlist, so labor persisted at `hours: 1` and parts at
`retailCostCents: 0` no matter what was passed, and `update_*` corrections
silently no-opped. A 46-hour estimate worth roughly nineteen thousand dollars was
written into a live customer order as about two thousand, with every call
reporting success.

The schemas differ per line-item type:

| Type | Correct fields |
|---|---|
| Labor | `hours`, `rateCents`, `costRateCents`, `note` |
| Part | `quantity`, `retailCostCents`, `wholesaleCostCents`, `note` |

Since v3.0.0 every canned-service line-item tool (fee, labor, part, subcontract,
tire) takes its field list from the published contract of its route in the
generated catalog, so the fee tools send `amountCents`, `feeType` and `percent`
instead of the unit price fields that Shopmonkey ignored. Fields outside the
contract are dropped before sending. The catalog tools go further and refuse a
request with an undocumented top-level field. Neither path has been executed
against a live account yet.

### Filters and nested services

An ignored provider filter can return valid records for the wrong request, as [reported upstream](https://github.com/AbbottDevelopments/shopmonkey-mcp-server/issues/1).

- `search_customers` checks name tokens. Inspect the returned coverage and truncation before inferring that a person has no record.
- `list_orders` rechecks each requested filter. Use an exact string for the order number. A workflow column, a document type and archive state describe different attributes. For an active board include all types and request `archived=false`. When the native ID is known, `get_order` avoids a full scan.
- `list_services` reads the [nested collection](https://shopmonkey.dev/resources/order) once per call, validates all returned parents and children, sorts by ordinal and ID, then applies skip and limit. Recheck the order revision between pages. `list_labor` reads the same collection. A missing labor array means the response lacks evidence. An explicit empty array is valid.

### Time clock coverage

`list_timeclock` uses [timesheet search](https://shopmonkey.dev/resources/timeclock). Technician or date queries scan up to 5,000 events over at most 100 pages and recheck the branch, technician and time window. Location-only reads preserve native offsets. Unfinished searches fail explicitly. A query outside the observed history cannot establish zero hours.

Use inclusive start and exclusive end timestamps with offsets. Construct each local midnight separately across daylight saving changes. A date-only end includes the whole UTC day. An overlapping event retains its original boundaries. Clip it to the requested period before adding elapsed time. Open events remain provisional.

### Other routes

The existing `assign_label` route has not been independently confirmed here. Read checks do not grant write access.

## API Conventions

These are not limitations but important conventions to be aware of:

- **All money values are in integer cents** — Fields use `*Cents` naming (e.g., `amountCents`, `totalCostCents`, `unitPriceCents`). Never send decimal dollar amounts. Example: $150.50 = `15050`.
- **Updates use PUT, not PATCH** — The server sends only the fields you provide. The API merges the update; fields not included in the request retain their current values.
- **Order status values are PascalCase** — Valid values: `Estimate`, `RepairOrder`, `Invoice` (not snake_case).
- **Search replaces list for some resources** — Customers and vehicles use `POST .../search` endpoints instead of `GET` list endpoints.

## Filters (`where`)

Shopmonkey does not document its `where` grammar. Live probes on 2026-12-19 found Prisma-style filters applied
(`equals`, `not`, `in`, `notIn`, `lt`, `lte`, `gt`, `gte`, `contains`, `startsWith`, `endsWith`, `mode: "insensitive"`,
`AND`, `OR`, `NOT`, scalar and null equality) and everything else silently dropped, unknown operators and misspelled
fields alike, which returns every record. The server refuses such a filter before sending and withholds an answer whose
rows do not match it (`src/where-guard.ts`). Relation filters (a field of a linked record) are not proven and are
refused. A filter on a field the records do not return cannot be checked; `get_api_data` takes `verifyFilter: false`
for it. POST /part_return/search answers 500 unless `status` is `{"in": [...]}`.
