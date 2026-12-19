# Capabilities

This document maps every tool in the Shopmonkey MCP server to the use case it serves. Endpoints follow the [Shopmonkey REST API v3](https://shopmonkey.dev/overview) documentation; see [LIMITATIONS.md](./LIMITATIONS.md) for the ones that rest on field reports rather than published docs, and [API-PROVENANCE.md](./API-PROVENANCE.md) for what "verified" does and does not mean here.

## Use Case Groups

Tools serve two primary integration patterns:

- **Core MCP Integration**: AI agents (Claude, Cursor, etc.) read and write shop management data through structured tool calls.
- **Webhook/Event Integration**: Webhooks trigger downstream automations (for example DexDMS sync or CRM updates) when Shopmonkey events fire.

---

## Full API coverage (4 tools)

Every route in Shopmonkey's published API reference (390 routes across 46 resource pages, captured in
`src/catalog/routes.generated.ts`) is reachable through these tools. Each request is checked against the
documented path parameters, query parameters and top-level body fields before it is sent; Shopmonkey itself
accepts unknown fields and silently ignores them. Deletions, payments, customer messages, appointments and
webhook registrations need `confirm: true`. With `SHOPMONKEY_COMPANY_ID`/`SHOPMONKEY_LOCATION_ID` set, records from
another company or location are withheld (see [LIMITATIONS.md](./LIMITATIONS.md#confirmation-and-scope-on-the-catalog-tools)). `src/tests/api-coverage.test.ts` calls every route through the MCP
protocol and checks the exact method, path, query and body that reach the API.

| Tool | Access | Use Case |
|------|--------|----------|
| `search_api_routes` | read | Find a route by words, resource, method or read/write |
| `get_api_route` | read | Full contract of one route: path, query and body fields with types, required flags and allowed values |
| `get_api_data` | read | Call any read route: every GET plus the POST search and lookup routes |
| `execute_api_write` | write | Call any POST, PUT, PATCH or DELETE route; never retried when the outcome is uncertain (5xx, network), waits and retries after a 429 |

Routes are named `"<METHOD> <path>"`, for example `"POST /order/:orderId/service/:serviceId/labor"`.

### Web app routes, curated (7, not published)
Shopmonkey publishes no route to create, move along or delete a part or core return, to create or receive a purchase
order, or to put the vendor's invoice number on one, although its own web app does all of that on the same API. These
routes were read from the web app's code (`src/catalog/webapp-routes.ts`) and go through the same validator, accepting
only the fields listed there:
`GET /part_return/:id`, `PUT /part_return/:id` (status, credit invoice #, credit method, amounts, dates, reason, note),
`POST /part_return` (the app's return form plus one link: an order line, a PO line or a stock item; no vendor, Shopmonkey
takes it from the line), `DELETE /part_return/:id` (`confirm: true`), `POST /purchase_order` (a manual draft PO:
vendor, order, note, lines; it places no vendor order),
`PUT /purchase_order/:id` (vendor invoice # and note only; never lines, status or the vendor order # field, which Shopmonkey shows as the PO number) and `POST /message/internal` (a
staff-only note on an order; unlike `POST /message` it never reaches the customer, so it needs no `confirm`). They refuse
an empty change and null values. `search_api_routes` lists them
with `includeWebApp: true`; each answer marks them `source: webapp`. Receiving a purchase order goes only through
`receive_purchase_order`: the app saves the whole purchase order to do it, so the tool reads the PO, changes only the
received quantities of the named lines and sends everything else back as read.

### The rest of the web app (669 routes from the census, 154 refused)
The web app calls 1172 routes; 344 of them are published. The other 828 were found by reading the app's code as text
(build 8fd85031, `scripts/webapp-census`, never run) and are listed in `src/catalog/webapp-census.generated.ts`:

| Kind | Routes | Through | Gate |
|---|---:|---|---|
| Reads (GETs, and POSTs the app uses only to read: searches, reports, charts, availability) | 344 | `get_api_data` | none |
| Writes (exports, PDFs, validations, audiences and previews included, and the outside plate/VIN lookup that may be billed) | 325 | `execute_api_write` | always `confirm: true`; `get_api_route` names the stronger reason (money, deletes, messages, vendor orders, accounting) where the census found one |
| Never called by an agent | 153 + `POST /user/password` | refused, nothing sent | API keys, sign-in, MFA and passwords, billing and plan purchases, payout accounts and instant payouts, card readers, payment processing settings, third-party credentials and connect/disconnect, bulk import and data loads, Shopmonkey staff and internal tools (`/internal/`, except the app's own config and per-user store), including a user's MFA and lockout, deleting company data, the customer portal (every path segment that is `shared`, ends in `_shared` or starts with `shared_`) |

Live (run 8, 2026-12-15, on build 5fea45ca; kept for the routes build 8fd85031 still calls): of the 344 reads, 88 answered
with data and 77 more are served to the API key (they answered with a parameter or feature message of their own); 82
answer 403 because the app serves them only to a signed-in user; 4 are not found; 93 were not called (91 for lack of an
id, 2 are new in build 8fd85031). `get_api_route` shows each route's result as `live`.

Their query keys (any plain name) and bodies pass through as given: Shopmonkey publishes no contract for them.
`get_api_route` shows the body fields the app's code was seen sending (`bodySeen`), how sure the census is of the method
(`certainty`) and, after a live probe, what the route answered (`live`). Areas: settings, reports, accounting, payments,
marketing, integrations, purchasing, inventory, messaging, AI assistant, HQ/multi-shop. `search_api_routes` lists them with
`includeWebApp: true`, and its `text` filter also matches the area.

## What a client sees besides the tools (4.1.0)

### Instructions
`initialize` (2025-era clients) and `server/discover` (2026-07-28) return the same short operating guide
(`src/instructions.ts`, under 2,500 characters) to every client model: named tools first, then `search_api_routes` →
`get_api_route` → `get_api_data` / `execute_api_write`; `confirm: true` only after the owner said yes (deletions, money,
customer messages, appointments, webhooks, user and role changes, every web-app write); `orderby`/`orderBy` as JSON
objects; the one-call board pull with `include`; `columns` (web-app routes only); web-app routes marked
`refused-to-key` answer 403 and belong in the Shopmonkey app; never-routes are refused; after a 429 every call holds and
"the request was not run" means nothing happened; `server_status` for health; the help center tools for how-to.

### Tool titles and hints
Every tool carries a `title` ("Add labor to a service") and all four MCP hints, computed in one place
(`src/tool-meta.ts`) from the same facts the server acts on:

| Hint | True for |
|---|---|
| `readOnlyHint` | Reads: `get_`, `list_`, `search_`, `report_` tools and `server_status` (the tools listed while writes are off) |
| `destructiveHint` | Exactly the tools behind a confirm gate: deletions, money, customer messages, appointments, webhooks, user and role changes, the legacy tools in `LEGACY_CONFIRM`, every named tool whose route `needsConfirmation`, and `execute_api_write` (it can reach any write); also `receive_purchase_order`, which saves a whole PO and raises stock (`WHOLE_RECORD_SAVES`). Additive writes (create, add, update) are false |
| `idempotentHint` | Reads, PUT updates and deletions (repeating one leaves the same state), and `receive_purchase_order` (absolute totals); false for creates, adds and other POST writes, and for `execute_api_write` |
| `openWorldHint` | Every tool that reaches Shopmonkey or its help center; false for `search_api_routes`, `get_api_route` and `server_status`, which answer from this process |

`lookup_vehicle_by_vin` and `lookup_vehicle_by_plate` call GET validators but keep the write class their names give them
(hidden while writes are off): `readOnlyHint` false, `destructiveHint` false, `idempotentHint` true.

### Prompts (5)
Shop routines from the shop's playbooks, written as instructions to the model (`src/prompts.ts`). Each one reads only:
nothing is created, changed, sent or deleted unless the owner asks in the conversation. No customer data is in the
prompt text; an argument is checked (an id or order number, an ISO 8601 date) before it is put in.

| Prompt | Arguments | What it does |
|---|---|---|
| `shop_health` | none | Start-of-session check: `server_status`, the active board per column and status, purchase orders ordered and not received, drafts, open returns, open estimates. Red lines first |
| `board_review` | none | Every active order against its column SLA (the column's own threshold, else Incoming 24 h, MPI 24 h, Estimate 48 h, Parts Ordered 72 h, Ready For Repair 24 h, Completed 24 h): stuck, untyped (no order-type label), labor with no technician, parts not received, completed not invoiced, zero estimates |
| `parts_and_returns` | none | Purchase orders not received and drafts over 7 days, purchase orders tied to no repair order, open part and core returns by type, vendor and age (0-7, 8-30, over 30 days) with amounts, refunded returns with no credit invoice number |
| `order_summary` | `orderId` (required: id or order number) | One order: header, services with labor, parts, fees, subcontracts and tires, authorizations, parts summary, payments, and what is missing |
| `daily_brief` | `since` (optional ISO 8601; default 24 hours ago) | What changed: orders new, moved, authorized, invoiced and paid; invoiced totals; new purchase orders; returns created, returned, refunded; hours per technician; today's appointments |

An unknown prompt, a missing or unknown argument, or an unsafe value is a JSON-RPC `-32602` error.

### Resources (read-only, no Shopmonkey call)

| URI | Content |
|---|---|
| `shopmonkey://catalog/summary` | Counts: documented routes (reads, writes, resource pages), web-app curated routes, census routes (build, reads, writes), refused routes, registered and listed tools |
| `shopmonkey://route/{routeId}` (template) | The contract of one route, the same JSON `get_api_route` returns; `routeId` is URL-encoded, e.g. `shopmonkey://route/GET%20%2Forder%2F%3Aid` |
| `shopmonkey://never` | Every refused route with its reason |

A URI the server does not serve (or a never-route through the template) is a JSON-RPC `-32602` "Resource not found"
error. Both protocol eras expose the same instructions, prompts and resources (`src/tests/http-transport.test.ts`).

### Typed outputs (4.7.0)

45 read tools list an `outputSchema` and answer with `structuredContent` (the same object as their JSON text), so a
client can read fields without parsing text (`src/output-schemas.ts`). The 17 scoped tools are listed only when the
company and location IDs are set, and the 19 named read routes leave the list in the compact profile:

| Shape | Tools |
|---|---|
| Route read: `route`, `request`, `data`, `meta` | `get_api_data` and every named read route (`list_order_parts`, `get_order_parts_summary`, `search_purchase_orders`, `get_purchase_order_activity`, `search_part_returns`, `get_part_return`, `search_inventory_parts`, `list_messages`...) |
| Scoped record: `record`, `scope` | `get_purchase_order`, `get_vendor`, `get_inspection`, `get_role` and the other scoped `get_` tools |
| Scoped page: `rows`, `scope`, `requested`, `nextSkip`, `total`, `hasMore` | `list_purchase_orders`, `list_vendors`, `list_inspections` and the other scoped `list_` tools |
| Record: the Shopmonkey record (the schema only says it is an object with a string `id`) | `get_order`, `get_customer`, `get_vehicle` |
| Own shape | `server_status`, `get_write_journal`, `search_api_routes`, `get_api_route`, `search_customers` |

Each schema states only what this server's code always sets; Shopmonkey's records inside stay open objects. The server
checks every answer against its schema before sending it: an answer that does not fit (none is known) comes back as an
error that still carries the whole text, and is reported to Sentry. A typed answer travels twice (text and structure),
so `get_order_pdf` (up to 10 MiB of base64) is left out. Tools that answer with a bare list (`list_orders`,
`list_labels`, `list_users`, `list_canned_services`...) keep a text answer only.

### Tool-choice eval

`evals/tool-choice.json` holds 44 shop tasks in the shop's own words with the tool a client should call first.
`npm run eval:tools` asks a model (needs `ANTHROPIC_API_KEY`; `EVAL_MODEL`, default `claude-haiku-5-5`) with the full
172-tool list and the server instructions; `--prompt` and `--score` run it with any other model or agent (exit 2 means
nothing was run). On 2026-12-15 an agent on a Haiku model, given only the `--prompt` file (tool list and instructions),
picked an accepted tool for 42 of 42 tasks (the two `search_vehicles` tasks were added on 2026-12-19, after that run). The accepted answers were written by the author of the tool descriptions and
allow one to three tools per task, so this is a regression check on descriptions, not an independent benchmark.

## Help center (3 tools)

Shopmonkey's official help center (support.shopmonkey.io; the old help.shopmonkey.io redirects there) read live through
its public Help Center API, so answers follow the current articles. No copy of the articles lives in this repository.
No API key is needed and nothing is written. Each tool takes `language`: `en` (default, all 356 articles), `es` or `fr`
(258 translated articles each).

| Tool | Access | Use Case |
|------|--------|----------|
| `search_help_center` | read | Find how a feature works, where a setting lives or what a report shows |
| `get_help_article` | read | Read one article in full, as plain text with its address and section |
| `list_help_center` | read | Table of contents: every category and section, or the articles of one section |

[KNOWLEDGE-BASE-COVERAGE.md](./KNOWLEDGE-BASE-COVERAGE.md) maps each help center section to the API routes behind it, and lists the features that the published API does not reach.

## Shop workflow tools (72 tools)

Typed one-route tools for the daily work of a service writer, parts person and technicians. Each schema is
built from the catalog and each call goes through the same validated executor. `SHOPMONKEY_TOOL_PROFILE=compact`
hides them for clients with a small tool budget; the four tools above still reach every route.

Path parameters are top-level arguments; body fields go inside `body`, query parameters inside `query`.

| Tool | Shopmonkey route | Access |
|------|------------------|--------|
| `add_labor_to_service` | `POST /v3/order/:orderId/service/:serviceId/labor` | write |
| `update_service_labor` | `PUT /v3/order/:orderId/service/:serviceId/labor/:id` | write |
| `remove_service_labor` | `DELETE /v3/order/:orderId/service/:serviceId/labor/:id` | write |
| `add_part_to_service` | `POST /v3/order/:orderId/service/:serviceId/part` | write |
| `update_service_part` | `PUT /v3/order/:orderId/service/:serviceId/part/:id` | write |
| `remove_service_part` | `DELETE /v3/order/:orderId/service/:serviceId/part/:id` | write |
| `add_fee_to_service` | `POST /v3/order/:orderId/service/:serviceId/fee` | write |
| `update_service_fee` | `PUT /v3/order/:orderId/service/:serviceId/fee/:id` | write |
| `remove_service_fee` | `DELETE /v3/order/:orderId/service/:serviceId/fee/:id` | write |
| `add_subcontract_to_service` | `POST /v3/order/:orderId/service/:serviceId/subcontract` | write |
| `update_service_subcontract` | `PUT /v3/order/:orderId/service/:serviceId/subcontract/:id` | write |
| `remove_service_subcontract` | `DELETE /v3/order/:orderId/service/:serviceId/subcontract/:id` | write |
| `add_tire_to_service` | `POST /v3/order/:orderId/service/:serviceId/tire` | write |
| `update_service_tire` | `PUT /v3/order/:orderId/service/:serviceId/tire/:id` | write |
| `remove_service_tire` | `DELETE /v3/order/:orderId/service/:serviceId/tire/:id` | write |
| `remove_service_from_order` | `DELETE /v3/order/:orderId/service/:id` | write |
| `list_order_authorizations` | `GET /v3/order/:id/authorization` | read |
| `create_order_authorization` | `POST /v3/order/:id/authorization` | write |
| `update_order_authorization` | `PUT /v3/order/:id/authorization/:authorizationId` | write |
| `calculate_order_pricing` | `POST /v3/order/:id/calculated_pricing` | write |
| `move_order` | `PUT /v3/order/:id/move` | write |
| `get_order_pdf` | `GET /v3/order/:id/pdf` | read |
| `add_order_file` | `POST /v3/order/:id/file` | write |
| `remove_order_file` | `DELETE /v3/order/:id/file/:fileId` | write |
| `list_order_parts` | `GET /v3/order/:orderId/part` | read |
| `get_order_parts_summary` | `GET /v3/order/:orderId/part/summary` | read |
| `list_order_tires` | `GET /v3/order/:orderId/tire` | read |
| `reserve_order_inventory` | `PUT /v3/order/:orderId/bulk_reserve` | write |
| `list_customer_orders` | `GET /v3/customer/:id/order` | read |
| `list_vehicle_orders` | `GET /v3/vehicle/:id/order` | read |
| `list_workflow_orders` | `GET /v3/workflow/list/:statusId` | read |
| `create_inspection` | `POST /v3/inspection` | write |
| `update_inspection` | `PUT /v3/inspection/:id` | write |
| `delete_inspection` | `DELETE /v3/inspection/:id` | write |
| `add_inspection_item` | `POST /v3/inspection/:id/item` | write |
| `update_inspection_item` | `PUT /v3/inspection/:id/item/:itemId` | write |
| `remove_inspection_item` | `DELETE /v3/inspection/:id/item/:itemId` | write |
| `add_inspection_item_file` | `POST /v3/inspection/:id/item/:itemId/file` | write |
| `add_inspection_status_detail` | `POST /v3/inspection/item/:itemId/status_detail` | write |
| `update_inspection_status_detail` | `PUT /v3/inspection/item/:itemId/status_detail/:statusDetailId` | write |
| `clock_in` | `POST /v3/timesheet/clock_in` | write |
| `clock_out` | `PUT /v3/timesheet/:id/clock_out` | write |
| `update_timesheet_note` | `PUT /v3/timesheet/:id/note` | write |
| `get_timesheet` | `GET /v3/timesheet/:id` | read |
| `list_time_tracking_users` | `GET /v3/timesheet/user/detail` | read |
| `search_inventory_parts` | `POST /v3/inventory_part/search` | read |
| `create_inventory_part` | `POST /v3/inventory_part` | write |
| `update_inventory_part` | `PUT /v3/inventory_part/:id` | write |
| `get_part_availability` | `GET /v3/inventory_part/:sku/availability` | read |
| `search_compatible_parts` | `POST /v3/part/compatible_options` | read |
| `search_purchase_orders` | `POST /v3/purchase_order/search` | read |
| `get_purchase_order_activity` | `GET /v3/purchase_order/:id/activity` | read |
| `search_part_returns` | `POST /v3/part_return/search` | read |
| `get_part_return` | `GET /v3/part_return/:id` (web app route) | read |
| `update_part_return` | `PUT /v3/part_return/:id` (web app route) | write |
| `delete_part_return` | `DELETE /v3/part_return/:id` (web app route; `confirm: true`) | write |
| `update_purchase_order` | `PUT /v3/purchase_order/:id` (web app route: vendor invoice #, note) | write |
| `receive_purchase_order` | `GET` then `PUT /v3/purchase_order/:id` (web app route: the PO form saved whole, received quantities of the named lines changed) | write |
| `create_part_return` | `GET /v3/order/:orderId/part` then `POST /v3/part_return` (web app route: part or core return from an order line) | write |
| `add_internal_note` | `POST /v3/message/internal` (web app route: staff-only note on an order) | write |
| `add_customer_email` | `POST /v3/customer/:id/email` | write |
| `update_customer_email` | `PUT /v3/customer/:id/email/:emailId` | write |
| `remove_customer_email` | `DELETE /v3/customer/:id/email/:emailId` | write |
| `update_customer_phone` | `PUT /v3/customer/:id/phone_number/:phoneNumberId` | write |
| `remove_customer_phone` | `DELETE /v3/customer/:id/phone_number/:phoneNumberId` | write |
| `list_vehicle_mileage` | `GET /v3/vehicle/:parentId/mileage` | read |
| `record_vehicle_mileage` | `POST /v3/vehicle/:id/mileage` | write |
| `list_messages` | `GET /v3/message` | read |
| `get_message` | `GET /v3/message/:id` | read |
| `send_message` | `POST /v3/message` | write |
| `record_refund` | `POST /v3/integration/payment/manual/refund` | write |
| `delete_payment` | `DELETE /v3/integration/payment/manual/:id` | write |

---

### Work Orders (6 tools)

| Tool | Description | Use Case |
|------|-------------|----------|
| `list_orders` | List work orders with filters (status, customer, location). Valid statuses: `Estimate`, `RepairOrder`, `Invoice` | Core MCP — browse/filter shop work |
| `get_order` | Get full work order details including line items and totals | Core MCP — deep dive on a specific job |
| `get_order_file` | The order PDF (`documentType`, default invoice) as an MCP blob resource a client can save; `get_order_pdf` gives base64 text | Core MCP — mail a copy of an invoice |
| `create_order` | Create a new work order | Core MCP — open new jobs via chat |
| `update_order` | Update work order fields (status, assignment, notes) | Core MCP — advance jobs through workflow |
| `add_service_to_order` | Add a service or canned-service template to an order | Core MCP — prepare scoped work on an existing order |
| `update_service` | Update a service on an order (name, notes, ordinal, authorization fields) | Core MCP — adjust scoped work |

API reference: [Order resources](https://shopmonkey.dev/resources/order)

### Customers (6 tools)

| Tool | Description | Use Case |
|------|-------------|----------|
| `search_customers` | Full-body search across all customer fields | Core MCP — find customers by name, address, etc. |
| `search_customers_by_email` | Look up a customer by email address | Core MCP — quick email lookup for returning customers |
| `search_customers_by_phone` | Look up a customer by phone number | Core MCP — caller-ID style lookup |
| `get_customer` | Get full customer profile | Core MCP — review customer history |
| `create_customer` | Create a new customer (name and address fields) | Core MCP — onboard new customers via chat |
| `update_customer` | Update customer information | Core MCP — correct/update customer records |

API reference: [Customer resources](https://shopmonkey.dev/resources/customer)

> **Note:** Email and phone are sub-resources in Shopmonkey. Use `add_customer_email`, `update_customer_email`, `remove_customer_email`, `update_customer_phone` and `remove_customer_phone`. The reference documents no route that adds a new phone number.

### Vehicles (8 tools)

| Tool | Description | Use Case |
|------|-------------|----------|
| `search_vehicles` | Find vehicles already in the shop by VIN (full or the last 6+), unit / stock number, plate, or year-make-model words in any order; every row is checked against the filter, so an empty answer means none | Core MCP — "is this car already in Shopmonkey?" in one call |
| `list_vehicles_for_customer` | List all vehicles belonging to a specific customer | Core MCP — see a customer's fleet |
| `lookup_vehicle_by_vin` | Look up a vehicle by VIN number | Core MCP — instant VIN decode in chat |
| `lookup_vehicle_by_plate` | Check a plate with Shopmonkey's validator (US, CA, MX or PR) | Core MCP — answers accepted or an error; it does not search your vehicles |
| `list_vehicle_owners` | List owners associated with a vehicle | Core MCP — ownership chain for used vehicles |
| `get_vehicle` | Get full vehicle details | Core MCP — review vehicle specs and history |
| `create_vehicle` | Add a vehicle (optionally linked to customer), with unit / stock number, trim, engine, transmission and plate state | Core MCP — register new vehicles |
| `update_vehicle` | Update vehicle data (year, make, model, unit, trim, engine...) and report which fields Shopmonkey stored | Core MCP — correct vehicle records |

API reference: [Vehicle resources](https://shopmonkey.dev/resources/vehicle)

### Inventory & Parts (4 tools)

| Tool | Description | Use Case |
|------|-------------|----------|
| `list_inventory_parts` | List parts inventory (documented `POST /inventory_part/search`) | Core MCP — check stock levels |
| `get_inventory_part` | Get single part details | Core MCP — part pricing and availability |
| `list_inventory_tires` | List tire inventory | Core MCP — tire stock check |
| `search_parts` | Search parts catalog by query (pages `POST /inventory_part/search`) | Core MCP — find parts for estimates |

### Appointments (4 tools)

| Tool | Description | Use Case |
|------|-------------|----------|
| `list_appointments` | List appointments with date and status filters | Core MCP — daily/weekly schedule view |
| `get_appointment` | Get full appointment details | Core MCP — appointment specifics |
| `create_appointment` | Book a new appointment | Core MCP — schedule work via chat |
| `update_appointment` | Reschedule or update an appointment | Core MCP — manage schedule changes |

API reference: [Appointment resources](https://shopmonkey.dev/resources/appointment)

### Payments (4 tools)

| Tool | Description | Use Case |
|------|-------------|----------|
| `list_payments` | List payments for an order | Core MCP — payment history |
| `get_payment` | Get payment details | Core MCP — payment verification |
| `create_payment` | Record a manual payment through `POST /integration/payment/manual/charge` (`amountCents` — integer cents, e.g., $150.50 = `15050`; `paymentType` such as `Cash`, `Card`, `Check`, `Reconditioning`; requires `confirm: true`) | Core MCP — record payments via chat |
| `record_internal_payment` | Record the whole balance of the shop's own invoice as Other / \"Internal\" without the owner form; refuses a customer's order, an estimate or RO, a part-paid order and any amount other than `expectedAmountCents`; reads the order back (`verified`) | Core MCP — close a recon order |

> **Important:** All money values use integer cents with `*Cents` field naming. Never send decimal dollar amounts.

### Technicians & Labor (5 tools)

| Tool | Description | Use Case |
|------|-------------|----------|
| `list_labor` | List labor line items on a service (requires orderId + serviceId) | Core MCP — labor tracking |
| `assign_technician` | Assign a technician to labor line items on an order | Core MCP — dispatch |
| `list_timeclock` | Technician clock-in/clock-out events | Core MCP — time tracking |
| `list_users` | List shop users and technicians | Core MCP — team roster |
| `get_user` | Get user/technician profile | Core MCP — tech details |

### Services & Canned Services (23 tools)

| Tool | Description | Use Case |
|------|-------------|----------|
| `list_services` | List services on work orders | Core MCP — service overview |
| `list_canned_services` | List pre-built service templates | Core MCP — service catalog |
| `get_canned_service` | Get canned service details with line items | Core MCP — template review |
| `create_canned_service` | Create a new canned service template | Core MCP — build service catalog |
| `update_canned_service` | Update canned service (pricing, flags, etc.) | Core MCP — maintain catalog |
| `delete_canned_service` | Delete a canned service template | Core MCP — catalog cleanup |
| `add_canned_service_fee` | Add a fee line item to a canned service | Core MCP — build service pricing |
| `update_canned_service_fee` | Update a fee line item | Core MCP — adjust pricing |
| `remove_canned_service_fee` | Remove a fee line item | Core MCP — pricing cleanup |
| `add_canned_service_labor` | Add a labor line item | Core MCP — define labor charges |
| `update_canned_service_labor` | Update a labor line item | Core MCP — adjust labor |
| `remove_canned_service_labor` | Remove a labor line item | Core MCP — labor cleanup |
| `add_canned_service_part` | Add a part line item | Core MCP — define parts in template |
| `update_canned_service_part` | Update a part line item | Core MCP — adjust parts |
| `remove_canned_service_part` | Remove a part line item | Core MCP — parts cleanup |
| `add_canned_service_subcontract` | Add a subcontract line item | Core MCP — define subcontracted work |
| `update_canned_service_subcontract` | Update a subcontract line item | Core MCP — adjust subcontracts |
| `remove_canned_service_subcontract` | Remove a subcontract line item | Core MCP — subcontract cleanup |
| `add_canned_service_tire` | Add a tire line item | Core MCP — define tire services |
| `update_canned_service_tire` | Update a tire line item | Core MCP — adjust tire pricing |
| `remove_canned_service_tire` | Remove a tire line item | Core MCP — tire cleanup |
| `list_customer_deferred_services` | List deferred (recommended but not yet performed) services for a customer | Core MCP — revenue opportunity surfacing |

API reference: [Canned Service resources](https://shopmonkey.dev/resources/canned_service)

> **Canned service line items** support 5 types (fee, labor, part, subcontract, tire) with full add/update/remove operations. This enables AI agents to build and maintain complete service templates including all pricing components.

### Webhooks (5 tools)

| Tool | Description | Use Case |
|------|-------------|----------|
| `list_webhooks` | List all registered webhooks (`GET /webhook` is not in the published reference) | Webhook — audit existing integrations |
| `get_webhook` | Get webhook details (URL, triggers, status) | Webhook — inspect webhook config |
| `create_webhook` | Register a new webhook endpoint with trigger types | **Webhook** — wire up downstream automations |
| `update_webhook` | Update a webhook (URL, triggers, enabled state) | Webhook — maintain integrations |
| `delete_webhook` | Delete a webhook | Webhook — cleanup |

API reference: [Webhook resources](https://shopmonkey.dev/resources/webhook)

**Supported trigger types:** `Appointment`, `Customer`, `Inspection`, `Inventory`, `Message`, `Order`, `Payment`, `PurchaseOrder`, `User`, `Vehicle`, `Vendor`

> **Webhook integration example:** Create a webhook with `triggers: ['Payment', 'Order']` pointing to an automation platform endpoint. When a repair order is marked paid in Shopmonkey, the webhook fires and can update downstream CRM or reporting systems.

### Reports — Composite (3 tools)

| Tool | Description | Use Case |
|------|-------------|----------|
| `report_revenue_summary` | Revenue totals by status (Estimate/RepairOrder/Invoice) and paid/unpaid split for a date range | Core MCP — financial overview |
| `report_appointment_summary` | Appointment counts by confirmation status for a date range | Core MCP — schedule analytics |
| `report_open_estimates` | Open unauthorized estimates with age-in-days calculation | Core MCP — follow-up opportunity pipeline |

> Reports are composited client-side from list endpoints (Shopmonkey has no native report API).
>
> Revenue is filtered on `invoicedDate`, not order creation date. Order-based reports page the full order list — the API ignores date filters, so the range cannot be narrowed server-side — and return `truncated: true` if the 1000-record safety cap was reached. `report_appointment_summary` uses `/appointment/search`, which does filter by date server-side. See [LIMITATIONS.md](./LIMITATIONS.md).

### Labels (4 tools)

| Tool | Description | Use Case |
|------|-------------|----------|
| `list_labels` | List labels, filterable by exact name or entity type | Core MCP — find a label ID |
| `get_label` | Get a single label by ID | Core MCP — label details |
| `assign_label` | Attach a label to an order, customer, vehicle or line item | Core MCP — tagging |
| `remove_ai_label` | Take a 🤖, `AI:` or `WAIT:` label off one order without the owner form; refuses any other label | Core MCP — tagging |

API reference: [Label resources](https://shopmonkey.dev/resources/label)

### Workflow & Locations (2 tools)

| Tool | Description | Use Case |
|------|-------------|----------|
| `list_workflow_statuses` | Get pipeline/workflow stages | Core MCP — understand shop workflow |
| `list_locations` | List shop locations (`GET /location` is not in the published reference) | Core MCP — multi-location support |

## Scoped reads (17 tools)

Read-only tools that require `SHOPMONKEY_COMPANY_ID` and `SHOPMONKEY_LOCATION_ID` and reject any record from
another company or location. List results report page coverage, not a full enumeration.

| Tool | Shopmonkey route |
|------|------------------|
| `list_inspections` | `GET /v3/inspection` (optional `orderId`) |
| `get_inspection` | `GET /v3/inspection/:id` |
| `list_inspection_items` | `GET /v3/inspection/item` (requires `inspectionId`) |
| `get_inspection_item` | `GET /v3/inspection/item/:id` |
| `list_inspection_quicknotes` | `GET /v3/inspection/item/quicknote` |
| `list_inspection_templates` | `GET /v3/inspection_template` |
| `get_inspection_template` | `GET /v3/inspection_template/:id` |
| `list_purchase_orders` | `GET /v3/purchase_order` (optional `orderId`) |
| `get_purchase_order` | `GET /v3/purchase_order/:id` |
| `list_roles` | `GET /v3/role` (company scope only) |
| `get_role` | `GET /v3/role/:id` (company scope only) |
| `list_labor_rates` | `GET /v3/labor_rate` |
| `get_labor_rate` | `GET /v3/labor_rate/:id` |
| `list_vendors` | `GET /v3/vendor` |
| `get_vendor` | `GET /v3/vendor/:id` |
| `list_inventory_categories` | `GET /v3/inventory_category` |
| `get_inventory_category` | `GET /v3/inventory_category/:id` |

---

## Owner approval of risky writes

Deletions, payments and refunds, customer messages, appointments, webhooks, user and role changes and every web-app
write need the owner's yes. On a client that can show a form (2026-07-28 with elicitation: Claude in chat, Claude
Code), the server asks the owner itself with an Approve / Reject form that lists the exact action, and runs it once on
approve; the model's `confirm: true` does not count there. A rejected or closed form sends nothing. Elsewhere
(2025-era clients, scheduled runs) `confirm: true` after the owner's yes in chat still unlocks the action. The write
journal records which way each gated action was allowed.

## Double-write protection and the agent letter (4.9.0)

- A create (create_*, the add_* line and note tools, record_refund, send_message, record_vehicle_mileage,
  execute_api_write POST except clock in and out) that sends the same request as one that wrote or may have written in
  the last 10 minutes, or as one still running, is refused before anything is sent (a named route tool and
  execute_api_write to the same route count as the same request);
  `repeat: true` lets a deliberate second copy through. The refusal names the time (CT) and the client.
- Notes written by an agent say which one: `🤖 AI-C |` for Claude, `🤖 AI-G |` for ChatGPT, on internal notes and
  part-return notes.

## Server status and write journal (2 tools)

Both answer from the server itself and never call Shopmonkey, so they are cheap and still work when the key is refused.
Listed in read-only mode.

| Tool | Access | Use Case |
|------|--------|----------|
| `server_status` | read | Version, uptime, catalog counts (documented routes, web-app routes, registered and listed tools), the time and route template of the last successful Shopmonkey call and of the last failure (HTTP status and error code only, never bodies, IDs or keys), whether a 429 cool-down holds requests and until when, whether writes are enabled, `keyRefused` when a 401 or a 403 `API-472811` came after the last success, the deployed `commit`, the hash of the listed tool names, and the write journal's state (durable, rows, last entry) |
| `get_write_journal` | read | What agents changed: one row per call of a write tool (dry runs and refusals included), newest first, with the time (UTC and CT), tool, signed-in account and client, `dryRun`, `confirm`, outcome (`written`, `no_write`, `refused`, `upstream_error`, `uncertain`, `partial`, `exception`), `verified` when the tool reports it, the record IDs among its arguments, and each Shopmonkey write plus any failed call (method, route, path with IDs only, status, code). `uncertain` means a write got no answer or a 5xx and may have been applied: read the record before retrying. Filters: `since`, `until` (a bare date is a whole day in CT), `tool`, `recordId`, `outcome`, `limit`. No argument values, bodies, results or error text are kept; rows are kept 400 days on the server volume |

---

## Summary

| Resource Group | Tools | Primary Pattern |
|---------------|-------|-----------------|
| Work Orders | 6 | Core MCP |
| Customers | 6 | Core MCP |
| Vehicles | 8 | Core MCP |
| Inventory & Parts | 4 | Core MCP |
| Appointments | 4 | Core MCP |
| Payments | 4 | Core MCP |
| Technicians & Labor | 5 | Core MCP |
| Services & Canned Services | 23 | Core MCP |
| Webhooks | 5 | **Webhook/Event** |
| Reports | 3 | Core MCP |
| Labels | 4 | Core MCP |
| Workflow & Locations | 2 | Core MCP |
| Scoped reads (company + location checked) | 17 | Core MCP |
| Full API coverage | 4 | Core MCP — every documented route, and 669 of the web app's own routes |
| Shop workflow tools | 72 | Core MCP (7 use web app routes, see above) |
| Help center | 3 | Shopmonkey's own documentation, live |
| Server status and write journal | 2 | Operations — no Shopmonkey call |
| **Total** | **172** | |
