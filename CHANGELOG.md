# Changelog

All notable changes to this project are documented here.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

Because other systems connect to this server as an MCP client, versions are cut
against the **tool contract**, not the internals:

| Bump | When |
|---|---|
| MAJOR | A tool is removed or renamed, or an existing argument changes meaning or becomes required |
| MINOR | A tool is added, or an argument is added without breaking existing calls |
| PATCH | A fix that leaves the tool contract unchanged |

A corrected endpoint is a PATCH if callers are unaffected and a MAJOR if it is
not — v1.1.0 is a MINOR despite making `orderId` required on `list_services`,
because the previous route returned 404 and no working call could break.

## [4.12.0] — 2026-12-19

Fail-closed filters, one return per part line on every path, and a health record for every tool.

### Added
- **Fail-closed `where` filters** (`src/where-guard.ts`) on every catalog read and write (`get_api_data`,
  `execute_api_write`, the named search routes). Shopmonkey documents `where` only as "an object to use for filtering".
  Probed live on 2026-12-19 against POST /vehicle/search (4,557 vehicles): it applies Prisma-style filters (scalar and
  null equality, `equals`, `not`, `in`, `notIn`, `lt`, `lte`, `gt`, `gte`, `contains`, `startsWith`, `endsWith`,
  `mode: "insensitive"`, `AND`, `OR`, `NOT`; each changed the count as expected) and silently drops everything else: an
  unknown operator (`like`, `regex`) and a misspelled field (`mkae`) each returned all 4,557. Before sending, a filter
  with anything outside that list is refused, with the list in the error. After a read, an answer is withheld when no
  returned row carries a filtered field (a misspelled or unknown field) or when a row misses the filter (not applied).
  `get_api_data` takes `verifyFilter: false` for a filter on a field the records do not return; writes are always
  checked, since a dropped filter on a write would change every record.
- POST /part_return/search: `status` must be `{"in": [...]}`; a bare value and `{"equals": ...}` answered 500 live
  (after three retries), so they are refused before sending.
- **`server_status.toolCalls`**: calls, errors, p50 / p95 / max latency and the last error time per tool since the
  process started, reads included (the write journal covers writes only), and the count of refused or withheld filters.

### Fixed
- **A part return through `execute_api_write` is checked like `create_part_return`**: one return per part or tire
  line. On 2026-12-15 `create_part_return` made a return on RO 5795 at 11:53 AM CT and another session made a second one
  for the same line at 3:42 PM CT through `execute_api_write POST /part_return` (USD 108.41 each): the raw route skipped
  the check and the repeat guard covers only identical requests within 10 minutes. The raw route now looks for a return
  on the same `partId` / `tireId` first and refuses with the existing return's id.

### Changed
- `search_vehicles`: a plate-only search adds `mode: "insensitive"`, so a plate stored in lower case is found too.

## [4.11.0] — 2026-12-19

Faster, smarter, more reliable: each change answers something the write journal or a live session showed.

### Added
- **`search_vehicles`**: finds vehicles already in the shop by VIN (all 17 characters or at least the last 6), unit /
  stock number, plate, or year-make-model words in any order (POST /vehicle/search). Until now an agent had to guess
  the web app's search body through `get_api_data`; one PO check on 2026-12-16 took 3 such searches to show a VIN was
  not in the shop. Checked live 2026-12-19: Shopmonkey applies an exact value and `{"contains": ...}` (case-sensitive),
  and silently drops an operator it does not know (`{"like": ...}` returned all 4,557 vehicles). So the tool sends only
  those two forms, matches words against the lower-case `computed_ymm`, checks every row again, and says so when rows
  that miss the filter come back. A plate alone is probed with the last 3 characters of its longest digit run, which
  every stored spelling contains (spaces, dashes, case), then matched with both sides normalized. Compact rows (owner,
  order count, last service); deleted vehicles, and those of another company or not linked to the configured location
  (`locationIds`), are left out and counted.
- `assign_label` takes `entityIds` (up to 50) to label many records of one type in one call, with a result per record.
- `create_vehicle` / `update_vehicle`: `unit` (stock number), `submodel`, `engine`, `transmission`, `drivetype`,
  `bodyStyle`, `licensePlateState`, `note`, `name`, `externalId`, `mileageUnit`; `create_vehicle` also takes
  `locationId` and defaults it to `SHOPMONKEY_LOCATION_ID`. `create_order` / `update_order`: `serviceWriterId`,
  `dueDate`, `purchaseOrderNumber`; `update_order` also `completedDate` and `archived`. In the journal's last 200 write
  calls, 30 (15%) went around these tools through `execute_api_write` (PUT /vehicle/:id 14, PUT /order/:id 10,
  POST /vehicle 3, POST /order 3) because these fields were missing.
- `list_users` takes `active` (true: the current team only; the shop has 7 active users among 23). Shopmonkey has no
  such filter, so the tool reads every page first, then filters and pages, and `skip` counts matching users.

### Changed
- **Compact answers**: every tool answers one-line JSON instead of indented JSON: 32% fewer characters on a real answer
  (a 200-row write journal: 148,659 → 100,818), so answers arrive and are read faster and long lists fit the context.
- `assign_label`: a label the record already carries (400 API-1168a0 "This label is already assigned") is an answer,
  `alreadyAssigned: true`, not an error. It was 12 of the last 200 write calls (6%), each journaled as `upstream_error`;
  the journal now marks such a call `no_write` (a new `noop` flag on the upstream row). Other errors are unchanged.
- `update_vehicle` reads the answer back like `update_order`: `applied`, `ignored` and `allApplied`, with the record
  under `vehicle`; a call with nothing to change is refused before anything is sent.
- `update_order` compares `dueDate` and `completedDate` as instants, so Shopmonkey's own date form does not read as
  "ignored".
- `list_users` leaves out each user's `meta` (Shopmonkey's sign-in trail: IP address, map position, session and request
  IDs): not shop data, and staff location should not travel with every user list.
- The server instructions name `search_vehicles` for finding a car.

### Security
- **A soft delete needs the owner.** A write whose body sets `deleted: true` (PUT /order/:id, PUT /vehicle/:id,
  PUT /customer/:id...) removes the record from the app like a DELETE, but the confirm gate looked only at the method and
  path, so `execute_api_write` sent it without the owner. It is now gated like a DELETE (owner form, or `confirm: true`
  after the owner's yes). `update_inventory_part`, the one named tool whose body has `deleted`, takes `confirm` and is
  marked destructive. Nothing in the journal shows such a call was made.

## [4.10.0] — 2026-12-15

### Added
- **`record_internal_payment`**: closes the shop's own invoice as internal (one manual payment, type Other, note
  "Internal", for the whole balance; no money moves) without the owner form. The owner chose this exception on
  2026-12-15: he closes recon cars by voice, where a form cannot be shown, and each try ended as "did not approve".
  The shop's own customer record is pinned in the new variable `SHOPMONKEY_HOUSE_CUSTOMER_ID` (unset = the tool refuses
  everything); the rest is read from Shopmonkey and a missing fact refuses: this location, status Invoice, nothing paid
  and no payment on file, total and balance equal to `expectedAmountCents`. The repeat guard covers it, and `repeat` is not
  offered for it: an order is closed once. Reads the order
  back (`verified`). `create_payment`, refunds, deletions and the payment routes behind `execute_api_write` keep their
  gate.
- **`get_order_file`**: the order PDF as an MCP blob resource, so a client can save it and attach it to a mail.
  `get_order_pdf` is unchanged (base64 text).

## [4.9.0] — 2026-12-15

### Added
- **Double-write protection** (`src/repeat-guard.ts`). Shopmonkey takes no idempotency key, so a create sent twice
  makes two payments, orders, parts or notes. A call of a create tool (create_*, the add_* line and note tools,
  record_refund, send_message, record_vehicle_mileage, and execute_api_write with a POST route other than clock in and
  out) that sends the same request as one that wrote, may have written (no answer) or partly wrote in the last 10
  minutes is refused, and so is one identical to a call still running; nothing is sent and the refusal is journaled.
  For the named route tools and execute_api_write the request is the identity: `add_part_to_service` and
  `execute_api_write` to the same route, path parameters, query and body are one call. Tools with their own code
  (create_order, create_payment, create_part_return...) are identified by their own arguments, so one of those retried
  through execute_api_write is not caught. confirm, repeat and dryRun do not count. The identity is a keyed hash
  (from `OAUTH_SIGNING_SECRET`) kept in a new journal column `args_hash`, so it cannot be turned back into values. A new
  optional argument `repeat: true` lets a deliberate second copy through. Updates, reads, dry runs and
  receive_purchase_order (which has its own checks) are not affected. The check runs before the owner approval, so the
  owner is never asked to approve an accidental repeat (one sent with `repeat: true` is shown as usual). When the
  journal cannot be read the check lets the call through.
- **The writing agent's letter on notes** (`src/agent-mark.ts`). The AI works under the owner's Shopmonkey user, so the
  app shows the owner for its changes. Internal notes (add_internal_note, execute_api_write POST /message/internal) and
  part-return notes now start with `🤖 AI-C |` when written by a Claude client and `🤖 AI-G |` by ChatGPT; an existing
  `🤖 AI |` keeps its place, so notes still start with `🤖 AI`, and a letter written by the model is replaced by the
  real one. The letter comes from the OAuth client's own registered name: it says which agent wrote, it does not prove
  it. Other clients' text is unchanged.

### Changed
- The instructions no longer send a model to the Shopmonkey app for `refused-to-key` routes: checked 2026-12-15 with
  the owner's own admin session, 33 of 34 such reads answer the same 403 API-472811 (features the shop's plan does not
  have: marketing campaigns, coupons, phone calls, chatbot, MOTOR data, multi-shop HQ, review requests, oil stickers),
  and every API key on the account was created by the owner's admin user, so no other key opens them. Only
  `GET /report/dynamic/all` answers the signed-in app and not the key. The other 50 refused routes were not tried. To
  stay under the 2500-character cap, the instructions no longer list the prompts (clients list them anyway).

## [4.8.0] — 2026-12-15

### Added
- **`remove_ai_label`**: takes a label off one order without the owner form, only when its name starts with 🤖, `AI: ` or
  `WAIT: `. The server reads the name from Shopmonkey, refuses every other label (a person's words, `TYPE:`) before any
  write, and reads the order back (`verified`). The owner gave a standing yes for agent labels on 2026-12-15: a
  scheduled run cannot answer a form, so labels agents set could never come off. `DELETE /label/:id/assign` through
  `execute_api_write` keeps its gate.

## [4.7.1] — 2026-12-15

### Changed
- `search_part_returns` (POST /part_return/search) says in its description that `where` values need operators:
  `{"status":{"in":["Ready","Returned"]}}` works, a bare `{"status":"Returned"}` answers 500 at Shopmonkey (checked live
  2026-12-15; the same 500 had been seen by the morning card run). `create_part_return` already uses `{"in":[...]}`.

## [4.7.0] — 2026-12-15

### Added
- **Typed outputs.** 45 read tools now list an `outputSchema` and answer with `structuredContent` equal to their JSON
  text: `get_api_data` and the named read routes (not `get_order_pdf`, whose base64 would travel twice), the scoped
  `get_`/`list_` tools, `get_order`, `get_customer`, `get_vehicle` (records: only "an object with a string id"),
  `server_status`, `get_write_journal`, `search_api_routes`, `get_api_route` and `search_customers`
  (`src/output-schemas.ts`). Schemas state only what the server always sets. Every answer is checked against its schema
  before it is sent; one that does not fit comes back as an error carrying the whole text, and is reported. Tools that
  answer with a bare list keep text only (structuredContent must be an object; changing their text would break
  callers). The text answers are unchanged.
- **Tool-choice eval.** `evals/tool-choice.json` (42 shop tasks and the tool to call first) and `npm run eval:tools`
  (a model with the live tool list and instructions, prompt caching and retries; `--prompt` / `--score` for any other
  model; exit 2 when nothing ran). Baseline 2026-12-15: 42/42 from an agent on a Haiku model given the `--prompt` file;
  the accepted answers come from the same author as the descriptions, so it is a regression check, not a benchmark. A
  test keeps the eval's tool names in step with the tool list.

## [4.6.0] — 2026-12-15

### Added
- **Host and Origin check on the MCP endpoint** (DNS rebinding; the MCP transport spec requires servers to validate
  `Origin`). A request addressed to another host, or with an `Origin` from another site, gets 403 before the token is
  checked. Allowed: `EXTERNAL_URL`'s host and origin, loopback, `https://claude.ai`, `https://chatgpt.com`,
  `https://chat.openai.com`, plus `MCP_ALLOWED_HOSTS` and `MCP_ALLOWED_ORIGINS`. Requests without `Origin` pass.
  `server_status.originGuard` counts refusals (reason and time only: the headers come from anyone, and the model reads
  server_status); the log names the refused host and origin.
- **`iss` in the authorization answer** (RFC 9207), on success and on error redirects, and
  `authorization_response_iss_parameter_supported: true` in the authorization server metadata, so a client that uses
  several servers can tell whose answer it got.
- **MCP conformance in CI.** `npm run conformance` runs the official suite (`@modelcontextprotocol/conformance` 0.1.16)
  against the built server behind the same check, with no real key or write switch whatever the shell exports;
  `conformance-baseline.yml` lists the scenarios that fail by design and why. Before this release the DNS-rebinding
  scenario failed; it passes now. CI now runs with read-only repository permissions and no stored checkout token.

## [4.5.2] — 2026-12-15

### Changed
- `create_part_return` writes who the return goes back to into the return's note, first line:
  `Vendor <name>; PO <number> (vendor order <number>); credit USD <amount>; invoice <number>`, then the caller's note.
  Shopmonkey's return has no vendor field and leaves the vendor empty when the part line only links to a PO (live run 10,
  2026-12-14), so the vendor comes from the PO (`GET /purchase_order_part/:id`, then `GET /purchase_order/:id`) or,
  when the PO names none or the line has no PO, from `GET /vendor/:id`. A lookup that fails leaves a gap and a warning;
  it never blocks the return. When the line's vendor is not the PO's, the note names the PO's vendor and the answer
  warns. The note is capped at 2000 characters; when that cuts the caller's note, the answer says how much was dropped.
  The answer adds `vendor`, `purchaseOrder` and `vendorOrder`.

## [4.5.1] — 2026-12-15

### Changed
- Gentler with Shopmonkey, faster when it is down (src/resilience.ts). Shopmonkey publishes no rate-limit numbers and
  its terms forbid getting around them, so the server reads them from each answer (one header family:
  `x-ratelimit-*-minute`, else `x-ratelimit-*`, else `ratelimit-*`). When 10% or less of the minute's budget is left,
  requests take turns one interval apart (60 s / limit); a request whose turn is further away than its caller can
  wait (30 s for reads, 10 s for writes) is refused with "the request was not run" (code `paced`) instead of being
  sent late. After 5 failures in a row within a minute that show Shopmonkey in trouble (no answer or a 5xx, on any
  route), requests are refused for 30 seconds ("the request was not run", code `circuit_open`); then one request tests
  Shopmonkey, and any answer from it (a success or a 4xx) closes the circuit. One Sentry event says it opened. Read
  retries wait a jittered 0.5–1 s, then 1–2 s, instead of a fixed 1 and 2 s. `server_status.shopmonkey` adds `pace`
  and `circuit`.
- Requests this server refused before sending (cool-down, pacing, open circuit) are not reported to Sentry one by one.

## [4.5.0] — 2026-12-15

### Added
- Owner approval for risky writes. Deletions, payments and refunds, customer messages, appointments, webhooks, user
  and role changes and every web-app write used to run on `confirm: true`, a flag the model sets. On a client that can
  show the owner a form (a 2026-07-28 request that declares elicitation: Claude in chat, Claude Code) the flag no
  longer counts: the server answers `input_required` with an Approve / Reject form that shows the exact action and
  runs it only on approve (`create_payment` included). Every argument is shown (pathParams, query and body fields one
  level down), record IDs, routes, amounts and destinations first; keys and values are JSON, so argument text cannot
  add lines; each value is cut to 240 characters, and an action whose form would still pass 3,000 characters is
  refused, never shown in part; cents also show in dollars. Arguments are checked before the owner is asked. The
  approval is signed (HMAC; the key is derived from `OAUTH_SIGNING_SECRET` while the journal is durable, else random
  per process), bound to the signed-in account and the registered client id, valid 10 minutes, tied to the exact tool
  and arguments, and used once (the nonce is kept on the volume). A forged, expired or other caller's approval is
  refused before the tool runs. Clients that cannot show a form (2025-era connections, scheduled runs, ChatGPT today)
  keep the confirm flag; a client that auto-accepts forms defeats the check, which only proves that an honest client
  asked a person.
- The write journal records how each gated action was allowed: `approval` is `form`, `declined` or `confirm_flag`,
  and the round that showed the form is journaled as `approval_requested`. A 4.4.0 journal file gets the column in
  place.

## [4.4.0] — 2026-12-15

### Added
- Write journal: every call of a tool that can write (dry runs and refusals included) gets one row in
  `write-journal.sqlite` on the server volume: time, tool, the signed-in account and client name (from the access
  token), `dryRun`, `confirm`, the outcome (`written`, `no_write`, `refused`, `upstream_error`, `partial`,
  `exception`, and `uncertain`: a write with no answer or a 5xx may have been applied, so the record is read before any
  retry), `verified` when the tool reports it, the record IDs among its arguments, and each Shopmonkey write the call
  made plus any failed call (method, route template, path with IDs only, status, code). No argument values, bodies, results or error text are
  kept; rows are pruned after 400 days. Shopmonkey's June 2026 terms make the shop answer for what an agent does.
- `get_write_journal` (read, answers without calling Shopmonkey): filter by `since`, `until` (a bare date is a whole
  day in CT), `tool`, `recordId`, `outcome`; newest first, with CT times. 168 tools; 64 read-only with writes off (81
  with scope IDs).
- `server_status.journal`: durable, rows, last entry. `JOURNAL_PATH` overrides the file.

### Fixed
- A Shopmonkey refusal that a tool raises (a 4xx on a write) is no longer reported to Sentry as a server fault; serious
  Shopmonkey trouble is still reported by the client (no answer, 5xx, 429, key refused).

## [4.3.0] — 2026-12-15

### Added
- Error reporting to Sentry when `SENTRY_DSN` is set: crashes, unhandled rejections, unexpected tool faults (tagged
  with the tool), MCP request errors, and Shopmonkey trouble the owner should hear about (no answer, 5xx per route,
  a 429 cool-down, the key refused), at most one event per kind per 10 minutes. Sent: the error text (cut to 300
  characters), the tool, the route template, the status and Shopmonkey's code. Never sent: tool arguments or results,
  response bodies, headers, IP addresses, breadcrumbs; a Shopmonkey or MCP request error is reduced to its class,
  status and code. An unhandled rejection still crashes the process (Railway restarts it). No tracing, no
  auto-instrumentation.
- `receive_purchase_order` checks stock: for each received line linked to an inventory part or tire it reads the
  inventory record before and after the save; `verified` is false unless the quantity rose by exactly what was
  received, and the answer carries `stock` (before, after, expected and actual change, cost fields as reported). A dry
  run lists the stock a receive will move. Shopmonkey moves inventory cost with received quantities since
  September 2026; the cost is reported, not judged, since the shop's costing method sets it.
- `server_status`, `/health` and the catalog summary name the build: `commit` (Railway's deployed commit) and
  `tools.hash`, the first 12 hex of the SHA-256 of the listed tool names. A client listing fewer tools or a different
  set holds an older list (Claude sessions keep the list they started with): start a new session.
- `src/tests/tool-names.txt` pins the full tool list: a removed or renamed tool fails the build, so releases stay
  additive.

### Changed
- `/ready`, Railway's deploy gate, also requires a non-empty tool list, so a build that registers no tools never takes
  traffic.
- `npm test` drops `SENTRY_*` and `RAILWAY_*` variables, so a Railway build never reports test errors to Sentry.

## [4.2.0] — 2026-12-15

### Added
- `receive_purchase_order`: receive parts and tires on a purchase order, the one parts step that still needed the
  web app. Shopmonkey publishes no route for it; the web app (build 8fd85031, read from its code) receives by saving
  the whole PO form with `PUT /purchase_order/:id`: the same 13 fields it read, `receivedQuantity` (the running total
  per line, not a change) on the lines received, and the status it derives (everything received: Fulfilled; more
  received than before: Received). A partial receive is a line with less received than ordered. The tool reads the PO,
  changes only the received quantities of the named lines, sends every other value back as read, never sends
  `externalNumber` (the app fills it from the shown number; any other value renames the PO) and leaves out what reads
  null (the PUT keeps it). It refuses unknown or cancelled lines, more than ordered, a lower received quantity than
  before, cancelled POs, provider drafts not yet placed and a partial receive on a draft (the app receives a draft
  only in full, straight to Fulfilled), before anything is written. Cancelled lines count as zero in the Fulfilled
  check, as in the app. `dryRun: true` returns the exact body and the PO's `updatedDate` and sends nothing;
  `expectedUpdatedDate` refuses the write when the PO changed since (the whole-form save would otherwise overwrite a
  change made in the app in between). After the write it compares Shopmonkey's answer with what it sent and with the
  PO as read: received and ordered quantities, status, number, note, invoice number, vendor, and the unnamed lines
  (`verified`, `differences`). No `confirm`: receiving with evidence is free under the shop's rules. The generic
  `PUT /purchase_order/:id` (`update_purchase_order`, `execute_api_write`) still takes only the invoice number and note.
- `create_part_return`: a part or core return from a work-order part line, as the order screen's Part Return and Core
  Return buttons send it (`POST /part_return` with `partId`, `partReturnPartType: PartReturn` and `returnType`
  PartReturn or CoreReturn; no vendor: Shopmonkey takes it from the line). It reads the line first (quantity no more
  than the line, a vendor or a PO link required), checks the line has no return yet (the order screen holds one at a
  time, which also stops a retried call from making a second), prices a part return at the line cost times the
  quantity unless `amountCents` is given, and needs `amountCents` for a core.
- `delete_part_return` (`DELETE /part_return/:id`, `confirm: true`).
- Curated web-app routes (7, was 4): `POST /part_return` (the app's return form, one link to an order line, PO line or
  stock item, and its `partReturnPartType`), `DELETE /part_return/:id` and `POST /purchase_order` (a manual draft PO:
  vendor, order, note, lines; it places no vendor order, so no `confirm`). They leave the census list, which is now 669
  routes (344 reads, 325 writes; 153 refused).
- Live acceptance: the write plan gains a purchasing chain on the test order, run only through the deployed server
  (`runner-e2e.js`): a draft PO for the test part line under an existing vendor, received in full, read back; a part
  return and then a core return, each moved to Returned and Refunded with a test credit memo, read back and deleted;
  then the PO deleted, before the existing line and order cleanup. The existing 50 steps are unchanged.

### Changed
- `update_part_return` takes the app's full enums: status `NotRefundable`, credit method `Credit`.
- The server instructions name `receive_purchase_order` and `create_part_return` among the tools to start with (still
  under 2,500 characters).
- Tool count 167 (72 workflow tools). Read-only mode still lists 63 tools (80 with both scope IDs): the three new
  tools are writes. Their titles and hints come from `tool-meta.ts`: `delete_part_return` is destructive (confirm gate);
  `receive_purchase_order` is destructive and idempotent although it has no confirm gate (it saves a whole PO and
  raises stock; the same totals again change nothing), listed in `WHOLE_RECORD_SAVES`; `create_part_return` is
  additive.

## [4.1.0] — 2026-12-15

### Added
- Server instructions: `initialize` (2025 era) and `server/discover` (2026-07-28) return a short operating guide for
  any client model (`src/instructions.ts`, under 2,500 characters): named tools first, then `search_api_routes` →
  `get_api_route` → `get_api_data` / `execute_api_write`; `confirm: true` only after the owner's yes; `orderby` as a JSON
  object; the one-call board pull with `include`; `columns` on web-app routes; web-app routes refused to the key (403)
  belong in the Shopmonkey app; never-routes are refused; after a 429 calls hold and "the request was not run" means
  nothing happened; `server_status` and the help center tools.
- Every tool has a `title` ("Add labor to a service") and precise hints, computed in one place (`src/tool-meta.ts`):
  `destructiveHint` is true exactly for the tools behind a confirm gate (deletions, money, customer messages,
  appointments, webhooks, user and role changes, and `execute_api_write`) and false for additive writes, which 4.0
  marked destructive; `idempotentHint` is true for reads, PUT updates and deletions; `openWorldHint` is false for the
  three tools that answer from memory (`search_api_routes`, `get_api_route`, `server_status`). The server info carries
  the title "Shopmonkey".
- MCP prompts (`src/prompts.ts`), read-only shop routines from the shop's playbooks: `shop_health`, `board_review`
  (column SLAs, untyped orders, labor with no technician, parts not received, completed not invoiced),
  `parts_and_returns` (purchase orders not received, parts on no repair order, open returns and cores by age),
  `order_summary` (argument `orderId`, an id or order number) and `daily_brief` (optional `since`). Arguments are
  checked; an unknown prompt or argument is a JSON-RPC `-32602` error.
- MCP resources (`src/resources.ts`), built from the catalog without calling Shopmonkey: `shopmonkey://catalog/summary`,
  the template `shopmonkey://route/{routeId}` (the `get_api_route` answer, URL-encoded id) and `shopmonkey://never`
  (the refused routes and why). An unknown URI is "Resource not found" (`-32602`).
- Both protocol eras expose the same instructions, prompts and resources (HTTP tests over a 2025-11-25 initialize and
  2026-07-28 requests).

### Fixed
- The web-app census missed customer-portal routes whose path segment starts with `shared_`. Five were usable and are
  now refused before anything is sent: `GET /shared_appointment/:id`, `POST /shared_appointment/:id/availability`,
  `GET /shared_canned_service/bookable`, `GET /integration/shared_payment/:id/pdf` and
  `POST /integration/shared_payment/:id/email`. The portal rule in `scripts/generate-webapp-census.mjs` now matches a
  segment that is `shared`, ends in `_shared` or starts with `shared_`, and a test reads every census path segment by
  segment. Totals: 672 usable census routes (344 reads, 328 writes) and 153 refused (was 677: 347 and 330, and 148).

### Changed
- `lookup_vehicle_by_vin` and `lookup_vehicle_by_plate` count as read tools (they call Shopmonkey's read-only validators): listed with writes off, `readOnlyHint` true. Read-only mode lists 63 tools (80 with both scope IDs).


## [4.0.2] — 2026-12-15

### Changed
- The web-app census follows the new Shopmonkey web app build 8fd85031 (was 5fea45ca; 660 chunks read as text, never
  run). The app now calls 1172 routes, 828 of them unpublished: 10 added, 3 removed, no method changed. Added:
  `POST /hq_statement/search` and `GET /reputation/:locationId/review` (reads), `GET /internal/github/pull_request`
  (a read), `POST /integration/turn14/purchase_order` (a write behind `confirm: true`, named as a real order with a
  parts vendor), and six Shopmonkey staff tools that are refused before anything is sent: a user's MFA settings,
  factor reset, sign-in lock and unlock (`/internal/mfa/:id/*`, five routes) and `POST /internal/vcdb/load` (loads
  the shared vehicle database). Removed: `GET /entity_change` (the app now searches with `POST /entity_change/search`),
  `GET /eds/server` and `GET /coupon/:id/code/export`. Every `/internal/` route except the app's own config and per-user store is now
  refused as a Shopmonkey staff or internal tool (`GET /internal/github/pull_request`, `GET /internal/hitch/import/template`).
  Totals: 677 usable census routes (347 reads, 330 writes) and 148 refused (was 678: 351 and 327, and 140). Live results from run 8 stay on the routes the new build still calls.
  `src/catalog/webapp-paths.baseline.txt` is at build 8fd85031 (351 paths).
- `POST /report/sales` and `POST /report/technicians/summary` are writes behind `confirm: true`, like the other report
  routes the app also exports to a file. Both answered 403 to the API key in run 8, so no working read is lost.

### Fixed
- The census gave the same report route a different purpose from run to run: when the app's action name and its
  table-export label were the same length, Python's string hash seed picked the winner, and with it whether the route
  was a read or a write. Ties now go by name, so `routes.json` is the same on every run.

## [4.0.1] — 2026-12-15

### Added
- What the live probe found for the web app's routes (run 8, 2026-12-15, through the deployed 3.7.0): of the 351 census
  reads, 257 were called with the API key. 89 answered with data, 79 were served but answered with a missing
  parameter, a feature that is not connected (QuickBooks Online, BackOffice) or no record for the id tried, 85 were
  refused to the API key with a 403 (the app serves them only to a signed-in user: marketing campaigns, chatbot,
  company and location-group settings, EDS, parts of MOTOR) and 4 answered "Route not found". 94 were not called: no
  id was available (QuickBooks references, HQ records). `get_api_route` shows each result as `live`, and
  `search_api_routes` shows its verdict.

### Fixed
- A 403 `API-472811` no longer reads as a broken key everywhere. On a web-app route the error says the app serves it
  only to a signed-in user and to do it in the app; on a published route it names both causes (a permission the key
  owner's role lacks, or a feature the account lacks). `server_status` sets `keyRefused` only for a 401, or for that
  403 on a route that worked earlier in this process or on the core published routes (orders, customers, vehicles,
  inspections, purchase orders, `GET /user/me`).

## [4.0.0] — 2026-12-15

MAJOR for the SDK and protocol change, not the tool contract: the 164 tools, their arguments, results and error texts
are unchanged.

### What changes for clients
- **2025-era clients: nothing.** claude.ai and ChatGPT connectors (which negotiate 2025-11-25 today) and any client on
  2025-06-18 or 2025-03-26 keep the same endpoint (`POST /`), the same OAuth and bearer check, the same `initialize`
  answer and the same SSE-framed replies. Checked against 3.6.0 over HTTP in five configurations (writes on with
  scope, writes on without scope, read-only, read-only with scope, compact): `initialize`, `tools/list` (164 / 147 / 61
  / 78 / 95 tools) and eight `tools/call` results (catalog search, argument check, confirm gate, unknown tool) are
  byte-identical.
- **MCP 2026-07-28 is now served** on the same endpoint and on stdio: no `initialize`, `server/discover`, and a
  per-request `_meta` envelope (`io.modelcontextprotocol/protocolVersion`, `io.modelcontextprotocol/clientCapabilities`)
  with the `MCP-Protocol-Version`, `Mcp-Method` and `Mcp-Name` headers. It lists the same tools and returns the same
  results as a 2025 client gets.
- A malformed 2026-07-28 request gets the SDK's HTTP 400 JSON-RPC error (-32602 for a bad envelope or a 2026 header
  without one, -32022 for a revision the server does not serve, -32020 when headers and body disagree).
- Edge cases no known client uses: an authenticated GET or DELETE on the MCP endpoint (any path except `/`, `/health`
  and `/ready`, which stay health checks) answers 405; before, GET opened an SSE stream that never carried a message and
  DELETE answered 200, though the server never issued a session. A JSON body that is not JSON-RPC answers -32600
  (was -32700).

### Changed
- `@modelcontextprotocol/sdk` 1.32.2 replaced by the v2 SDK: `@modelcontextprotocol/server` 2.5.0 and
  `@modelcontextprotocol/node` 2.1.2 (newest stable); `@modelcontextprotocol/client` 2.5.0 for the tests only.
  `npm audit`: 0 vulnerabilities; the lockfile drops the v1 SDK's Express stack.
- `src/http.ts`: one `createMcpHandler(createServer, { legacy: 'stateless' })`, wrapped with `toNodeHandler`, replaces
  the per-request `StreamableHTTPServerTransport`. It builds a fresh server per request and closes it when the exchange
  ends (a v2 `Server` serves one connection at a time). Shutdown closes the handler first, so open 2026-07-28 streams
  no longer hold SIGTERM to the 5-second timeout. A refused or failed MCP request is logged as one
  `MCP request error:` line.
- `src/index.ts`: `serveStdio(createServer)`; the first message pins the connection to 2025 (`initialize`) or
  2026-07-28.
- `src/server.ts`: request handlers registered by method name (`'tools/list'`, `'tools/call'`); logic unchanged.
- `src/types/tools.ts` exports the `Tool` type the tool modules declare (the SDK's `Tool` with plain JSON Schema
  objects, since v2 types schema values as mutable JSON); each module's one import line now points there.
- Tests: 1044 (was 1035). New: a pinned 2026-07-28 SDK client discovers, lists and calls `server_status` over HTTP;
  2025-11-25, 2025-06-18 and 2025-03-26 `initialize` plus `tools/call` over HTTP; both eras give identical
  `tools/list` and `tools/call` answers; malformed 2026-07-28 requests get the SDK's error and the server keeps
  serving; stdio with the 2025 handshake and pinned to 2026-07-28. The protocol negotiation test now states the
  2025-era handshake (2026-07-28 asked through `initialize` answers 2025-11-25).

## [3.7.0] — 2026-12-15

### Added
- The Shopmonkey web app's own routes. A census of the web app's code (build 5fea45ca, read as text and never run;
  `scripts/webapp-census`) found 1165 routes: 344 published on shopmonkey.dev and 821 only in the app (settings,
  reports, accounting, payments, marketing, integrations, purchasing, inventory, messaging, AI assistant, HQ).
  678 of them are now reachable through the catalog tools (`src/catalog/webapp-census.generated.ts`,
  `scripts/generate-webapp-census.mjs`): 351 reads through `get_api_data` (GETs, plus the POSTs the app uses only to
  read: searches, reports, charts, availability) and 327 writes through `execute_api_write` (exports, PDFs,
  validations, audiences and previews among them), every one of them behind
  `confirm: true` because their contract is read from the app, not published. Their query keys and bodies pass
  through as given; `get_api_route` shows the body fields seen in the app's code, the census certainty and any
  stronger reason for the owner's yes. `search_api_routes` lists them with `includeWebApp: true`; `server_status`
  counts them.
- Routes no agent may call are refused before anything is sent, with the reason (140 from the app, 1 published):
  API keys, sign-in, MFA and password, billing and plan purchases, payout accounts and instant payouts, card readers,
  payment processing settings, third-party credentials and connect/disconnect, bulk import, deleting company data,
  and the customer portal (the customer's side of estimates, invoices, payments and appointments).

### Changed
- The 56 legacy tools now have closed schemas too, so every one of the 164 tools refuses an argument it does not
  list. A tolerated `confirm: true` on a tool that takes none is dropped before the handler runs.
- Writes to users and roles (`/user`, `/role`) need `confirm: true`: who can see and do what is the owner's call.
- The end-to-end runner gained an extras phase (help center, include, a web-app read, validator refusals,
  `server_status`, the negotiated protocol); run 7 of the live acceptance is recorded.

## [3.6.0] — 2026-12-15

### Added
- `server_status` (read-only, listed with writes off): version, uptime, catalog counts (390 documented routes, 4 web-app
  routes, registered and listed tools), the time and route template of the last successful Shopmonkey call and of the
  last failure (HTTP status and error code only: no bodies, record IDs or keys), an active 429 cool-down and until when,
  the write switch, and `keyRefused` with `lastKeyRefusal` after a 401 or a 403 `API-472811`, kept through later
  unrelated failures (404, 429, timeouts) until a call succeeds again. It never calls Shopmonkey. 164 tools; 61 read-only by default, 78 with both scope IDs.
- `uptime.yml`: every 30 minutes GETs `/ready` and `/health` (repository variable `MCP_PUBLIC_URL`, default the current
  Railway URL); on failure it opens or updates one issue labeled `uptime` with the time (CT) and status codes, and closes
  it when both answer 200 again. Uses only the workflow token with `issues: write`.
- `scripts/webapp-drift.mjs` and `webapp-drift.yml`: weekly, reads app.shopmonkey.cloud's index.html, build id, the chunks
  listed there and in `_buildManifest.js` and the lazy chunks they name, extracts every `/v3` path literal by regex (the
  code is never run) and compares them with `src/catalog/webapp-paths.baseline.txt` (350 paths, build 5fea45ca); one issue
  labeled `webapp-drift` stays open while they differ. `npm run webapp:update` / `webapp:check`.
- Dependabot: weekly grouped update pull requests for npm and GitHub Actions.

### Changed
- Calls are checked against the tool's `inputSchema` before the handler runs: an argument the schema does not list
  (where `additionalProperties` is false) or a missing required one is refused with the allowed or required names.
  Found live: `search_api_routes({ query: "part_return" })` ignored `query` (the field is `text`) and returned all 394
  routes. `confirm` keeps its own message, and `confirm: true` is tolerated on tools that need none.
- A 401 from Shopmonkey now says the key is invalid, revoked or expired (or its creator was deactivated); a 403
  `API-472811` says the key owner's role lost a permission; both say an admin creates a new key while signed in as an
  active admin, sets `SHOPMONKEY_API_KEY` and restarts. Other 403s name both causes (a feature the account lacks, or a
  missing role permission). Before, both were a generic "Shopmonkey API error".
- `railway.json`: `ON_FAILURE` restarts raised from 3 to 10 (`ALWAYS` is not available on Railway's free and trial
  plans); the `/ready` health check stays.
- Dependencies: `@modelcontextprotocol/sdk` 1.32.2 (range raised from ^1.30.0; newest of the v1 package),
  `dotenv` 17.4.2 → 18.0.10, `typescript` 5.9.3 → 7.0.2 (tsconfig now lists `types: ["node"]`), `@types/node` 25.9.5 →
  25.9.13. `npm audit --omit=dev`: 0 vulnerabilities.
- Protocol: the SDK supports 2025-11-25, 2025-06-18, 2025-03-26, 2024-11-05 and 2024-10-07; `initialize` answers the
  client's version when supported and 2025-11-25 (the newest) otherwise, now covered by a test. The 2026-07-28 revision
  (no `initialize`, per-request envelope, `server/discover`) is only in the v2 SDK (`@modelcontextprotocol/server`), a
  separate migration not done here.

## [3.5.1] — 2026-12-15

### Fixed
- `update_purchase_order` no longer takes `externalNumber`. Set live on PO 9631 it replaced the PO number Shopmonkey
  shows (9631 became BT743294); it was cleared at once and the number is 9631 again. The route keeps `invoiceNumber`
  and `note`; the description says the note is replaced, so read it first.
- Tests assert the refusal messages and the nested include shape the web app sends.

## [3.5.0] — 2026-12-15

### Added
- `add_internal_note` (`POST /message/internal`, a web-app route): a staff-only note on an order, the way the AI marks
  its work (`🤖 AI | what | src | time`). It never reaches the customer, so it needs no `confirm`; `POST /message`
  (the customer thread) still does. 163 tools.

### Fixed
- `include` on list routes such as `GET /order` now goes out in the bracket form the Shopmonkey web app uses
  (`include[services][labors]=true`; `{}` sends `include=null`). Sent as JSON it was refused ("querystring/include must
  be object"), so a board pull with services and lines took about 140 calls instead of one per page.
- Web-app routes refuse an empty change and null values (review advice on 3.4.0).

## [3.4.0] — 2026-12-15

### Added
- Three routes the Shopmonkey web app uses on the same API but shopmonkey.dev does not publish, read from the app's
  code and validated like documented routes (`src/catalog/webapp-routes.ts`): `GET /part_return/:id`,
  `PUT /part_return/:id` (move a part or core return to Ready, Returned or Refunded and record the credit invoice #,
  credit method, amounts, dates, reason, note) and `PUT /purchase_order/:id` (vendor invoice #, vendor order #, note
  only). Named tools `get_part_return`, `update_part_return`, `update_purchase_order`; 162 tools.
  Why: the shop audit of 2026-12-15 found 187 returns never marked Refunded (USD 16,019) with no credit numbers and
  4 of 388 purchase orders carrying the vendor's invoice number; no published route can record either.
- `search_api_routes` takes `includeWebApp: true` to list them; route answers mark them `source: webapp`. The
  documented catalog stays at 390 routes.

## [3.3.2] — 2026-12-15

### Fixed
- `lookup_vehicle_by_plate` and `GET /vehicle/license_plate/:region/:plate`: Shopmonkey's plate validator answers
  success with no data, which the server reported as a failed read. It now answers "accepted". The region is the
  country (US, CA, MX or PR, as shopmonkey.dev documents); a state suffix such as `US-IL` is dropped, and any other
  region is refused before Shopmonkey is called. Found live on 2026-12-15.
- The catalog's `query` argument now says that `orderby` is a JSON object, `{"createdDate": "desc"}`: Shopmonkey
  refuses text such as `createdDate desc` (API-2aff8c). Checked live on `GET /order` and `GET /workflow/part`.
- The note on `GET /workflow/core_charge` records what Shopmonkey does with it on this account: unfiltered it times
  out, and every filter key is refused (ORM-c8f935).

## [3.3.1] — 2026-12-14

### Fixed
- Help center articles that are only a video (Quote to Cash and four payment webinars) came back with empty text;
  the video address is now kept. Found by reading all 356 articles through the deployed server.

## [3.3.0] — 2026-12-14

### Added
- `language` on `search_help_center`, `get_help_article` and `list_help_center`: `en` (default), `es` or `fr`. 258
  of the 356 articles are published in Spanish and French; an article with no translation says so.

### Changed
- After a 429 with Retry-After, every request from the server holds until that time instead of each one hitting
  Shopmonkey's limit again (which only keeps the account locked out). A hold longer than the request's limit (10 s for
  writes, 30 s for reads) fails fast with "the request was not run". The hold happens before a request takes one of
  the five connection slots, and a Retry-After over two minutes is capped, so the server cannot lock itself out.

## [3.2.1] — 2026-12-14

### Fixed
- `GET /vehicle/vin/:vin` answers `success` with no data when it accepts a VIN (its documented answer), and the
  SKU checks (`POST /inventory_part/sku_exists`, `POST /inventory_tire/sku_exists`) answer with no data when nothing
  has the SKU. The MCP reported these as failed reads; they now come back with `data: null` and a `meaning`. Every
  other read that succeeds with no data still fails.
- `lookup_vehicle_by_vin` says what the route does (validates a VIN; it does not search the shop's vehicles) and
  reports an accepted VIN instead of an error. Whether Shopmonkey refuses an invalid VIN was not seen live.
- Live-acceptance inputs: vehicle group `LightDuty`, PartsTech provider as a list.

## [3.2.0] — 2026-12-14

### Added
- Three read tools for Shopmonkey's official help center (support.shopmonkey.io, 356 articles), read live through its
  public Help Center API: `search_help_center`, `get_help_article` (article as plain text) and `list_help_center`
  (categories, sections, articles of a section). No key, no writes, no copy of the articles in the repo. 159 tools.
- docs/KNOWLEDGE-BASE-COVERAGE.md: each help center section mapped to the API routes behind it, and the features the
  published API does not reach (purchase order creation and receiving, built-in reports, parts punch-out,
  QuickBooks sync, card readers and payouts, CRM campaigns, accounting).

### Fixed
- A write turned away with HTTP 429 is retried once after the wait Shopmonkey asks for: the rate limiter refuses the
  request before it runs, so nothing is duplicated. Before, it was reported as "outcome uncertain" and the change
  never happened. A 5xx or network failure after a write is still never resent. A write wait over 10 seconds (30 for
  reads) fails fast with "the request was not run", so a long sleep cannot outlive the caller and meet a resend.
- Search and lookup tools called with no arguments (`search_inventory_parts`, `search_purchase_orders`,
  `search_part_returns`, any `get_api_data` search) send an empty filter; Shopmonkey refused a missing body with
  "body must be object".
- `list_roles` and `get_role` keep Shopmonkey's built-in roles (Admin, Service Writer, Technician), which carry no
  company; another company's role is still refused. Before, one built-in role failed the whole page.

Found by the end-to-end run through the deployed server on 2026-12-14 (docs/LIVE-ACCEPTANCE.md).

## [3.1.1] — 2026-12-14

### Changed
- Google sign-in no longer uses a client secret. Google posts the signed ID token straight to
  `/oauth/google/callback` (`response_type=id_token`, `response_mode=form_post`); the checks on it (Google's keys,
  issuer, audience, expiry, nonce, verified email, `OWNER_EMAILS`) and the consent page are unchanged.
  `GOOGLE_CLIENT_SECRET` and the token-endpoint call are gone, so only `GOOGLE_CLIENT_ID` and `OWNER_EMAILS` are
  configured, and neither is a secret.
- The Google client must be dedicated to this server (one redirect URI, no JavaScript origins); see
  docs/DEPLOYMENT.md. An unknown signing-key id refetches Google's keys at most once a minute.

## [3.1.0] — 2026-12-14

### Added
- Google sign-in for the OAuth flow. With `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` and `OWNER_EMAILS` set,
  `/authorize` sends the browser to Google; `/oauth/google/callback` takes the ID token from Google's token
  endpoint, checks its RS256 signature against Google's keys, the issuer, audience, expiry, nonce and verified
  email, and issues the client's code only for an address in `OWNER_EMAILS`. The password form is off in this
  mode and `OAUTH_PASSWORD` is no longer required. After Google, a consent page names the client and the host
  that receives access, with a warning for any host other than Claude or ChatGPT; the code is issued only after
  Allow. Tokens now carry the account; a Google-signed client loses access at its next refresh when its address
  leaves `OWNER_EMAILS`; password-era tokens stop renewing, so those clients reconnect once through Google. The
  consent page always asks for a connection the owner started just now, shows the client's age, and the client name
  is cut to 60 characters without control or direction characters; its CSP allows the redirect to the client. Calls
  to Google time out after 10 s; each sign-in decision is logged. Clients keep the
  same connection flow; each still needs its own live check. Tool contract unchanged.
- `npm test` also removes `GOOGLE_*` and `OWNER_EMAILS` during the Railway build; CI sets them as placeholders.

## [3.0.2] — 2026-12-14

### Fixed
- The Railway build runs `npm test` with the service variables present. With writes enabled and both scope IDs set,
  14 tests failed there (tool counts and scoped fixtures changed), so v3.0.0 and v3.0.1 could not deploy with the
  production configuration, and the suite could see the production key. `npm test` now runs through
  `scripts/run-tests.mjs`, which removes the deployment variables first. CI runs the suite a second time with those
  variables set to placeholders.

### Changed
- Docs: the production value of `MCP_ENABLE_WRITES` is `true` (CJ's decision, 2026-12-14), with the 195 write routes not executed live accepted as a known gap. Deployment acceptance step 4 now follows the configuration.

## [3.0.1] — 2026-12-14

Live acceptance against the Northwest Motors account (docs/LIVE-ACCEPTANCE.md): all 146 read routes answered
(118 pass; the rest are features that are off in the account, records the account does not have, one provider
quirk and one provider timeout) and 49 write routes passed on test records that were removed afterwards.

### Fixed

- `create_payment` sends `provider: "Manual"`, which the live API requires for manual charges although the
  reference does not publish that body.
- List query values go out as repeated keys (`provider=PartsTech&provider=Nexpart`), as the API parses lists,
  instead of a JSON string.

### Added

- `liveNote` on `get_api_route` (and in the matching workflow tool descriptions) for facts verified live that the
  reference does not state: `vehicleGroup` is `LightDuty`, clock-in returns `data.current`, timesheet search
  operators, the manual charge body, and known provider quirks.
- `scripts/live-acceptance/`: the generators and in-page runners used for the live run.

## [3.0.0] — 2026-12-14

Full coverage of the published Shopmonkey API.

### Breaking

- `create_payment` requires `confirm: true`. It called `POST /payment`, which is not a documented route, so no
  existing call recorded a payment.
- `create_appointment`, `update_appointment`, `create_webhook`, `update_webhook`, `delete_webhook`,
  `delete_canned_service` and `remove_canned_service_*` require `confirm: true`: they can notify a customer,
  delete data or send shop events to an outside URL.
- `add_/update_canned_service_*` refuse fields their documented route does not have, instead of dropping them.
  Fee, subcontract and tire take the documented fields (`amountCents`, `feeType`, `percent`, ...); the unit price
  fields they accepted before were ignored by Shopmonkey and never set anything. `add_canned_service_fee`,
  `_subcontract` and `_tire` require `name`, as the reference does.

### Added

- Route catalog generated from shopmonkey.dev (`scripts/generate-api-catalog.mjs`): all 390 documented routes
  across 46 resource pages, with path, query and body field contracts.
- `search_api_routes`, `get_api_route`, `get_api_data` and `execute_api_write`: any documented route can be
  read or written. Path, query and top-level body fields are checked against the documented contract before
  they are sent. Deletions, payments, customer messages, appointment creates and changes, and webhook
  registrations need `confirm: true`. With a configured company or location scope, reads withhold records (and records with
  embedded lines) from another company or location, and writes report them.
- 65 typed shop workflow tools built from the catalog: service line items (labor, parts, fees, subcontracts,
  tires), approvals, pricing, board moves, order PDFs and files, inspections, time clock, inventory parts,
  purchase orders, part returns, customer email and phone, mileage, messages, refunds.
- `SHOPMONKEY_TOOL_PROFILE=compact` for clients with a small tool budget.
- Coverage test that calls every catalog route through the MCP protocol; a test that fails when a hand-written
  tool calls an undocumented route; weekly docs drift workflow; read-only live check script (`npm run smoke:live`),
  run where the key is already injected, never through GitHub.
- Binary answers (order and purchase-order PDFs) come back as base64.

### Fixed

- `create_payment` now records through the documented `POST /integration/payment/manual/charge` with a
  `paymentType`; `method` and `notes` remain as aliases. `POST /payment` is not a documented route. It now
  requires `confirm: true`.
- `delete_canned_service` uses the documented soft delete `PATCH /canned_service/:id/delete`.
- `list_inventory_parts` and `search_parts` use the documented `POST /inventory_part/search`.
- Read-only POST routes (searches and lookups) are retried like GETs; writes never are. Retry safety is decided
  by the documented route a request matches, not by how its path ends.

## [2.0.0] — 2026-09-16

Private-production hardening for the Northwest Motors standalone bridge.

### Added

- Durable SQLite replay protection through `OAUTH_STATE_PATH`; only token hashes,
  kind and expiry are stored.
- Restart acceptance proving access tokens remain valid and consumed grants remain
  rejected when the signing secret and persistent state are retained.
- `/ready`, security headers, bounded OAuth endpoint rate limits and redacted JSON
  request completion logs.
- Private registry policy and Railway persistent-volume deployment instructions.

### Changed

- Remote OAuth is always required; the optional static token is diagnostic only.
- Production fails closed without a durable OAuth state path.
- Runtime, CI and deployment documentation are aligned on Node.js 24.
- Repository identity now points to `CJVlady/shopmonkey-mcp-server`.
- Railway readiness checks use `/ready`.

### Security

- Normal restarts no longer bypass authorization-code or refresh-token replay
  protection.
- Authorization responses and HTTP endpoints receive no-store, anti-framing,
  anti-sniffing and referrer protections.

## [1.1.1] — 2026-09-04

Security patch. No tool contract changes.

### Fixed

- **48 known vulnerabilities in transitive dependencies** (12 high), all reached
  through `@modelcontextprotocol/sdk`: `hono`, `fast-uri`, `path-to-regexp`,
  `@hono/node-server`, `qs`, `ip-address` and `body-parser`. The vulnerable
  versions were pinned by a stale lockfile rather than by the SDK — bumping the
  SDK alone changed nothing. Relocking moved every affected package past its fix
  version. Snyk now reports zero.
- **Prototype pollution in the report tools.** `report_revenue_summary` and
  `report_appointment_summary` build their breakdown maps keyed by a status field
  taken straight from the API response, so a value of `__proto__` or
  `constructor` reached `Object.prototype`. Both maps are now null-prototype.
- **The HTTP transport returned raw error text to callers.** A failed request
  answered with the exception message, which can carry internal paths, upstream
  URLs and Shopmonkey error detail. It is now logged server-side and answered
  with a generic message.

### Changed

- `@modelcontextprotocol/sdk` floor raised from `^1.12.1` to `^1.30.0`, matching
  what was already being installed and tested against.
- Plaintext HTTP in `src/http.ts` is documented in `docs/LIMITATIONS.md` as
  intentional — TLS terminates at the proxy in front of it — along with the
  condition that comes with it: do not expose this process directly.

## [1.1.0] — 2026-09-03

The first release informed by people running this server against real shops.
v1.0.0 was written entirely from Shopmonkey's published documentation without an
API key, and several tools called endpoints that do not exist. Most of this
release is correcting that, from two public forks and one live-account bug report.

Full credit in [CREDITS.md](CREDITS.md). Why the errors happened, and which were
ours versus changes on Shopmonkey's side, in [docs/API-PROVENANCE.md](docs/API-PROVENANCE.md).

### Fixed

- **`list_services` called a route that does not exist.** Services are nested
  under their order. Now `GET /order/:orderId/service`; `orderId` is required.
- **`list_labor` called a route that does not exist.** Labor is nested under
  order → service. Now `GET /order/:orderId/service/:serviceId/labor`; both
  `orderId` and `serviceId` are required.
- **`create_order` and `update_order` silently discarded `name`** (the order
  title) because it was missing from the field allowlists.
- **`search_customers_by_phone` sent the wrong body shape.** The endpoint takes
  `{ phoneNumbers: [{ number }] }`, not `{ phoneNumber }`.
- **Reports trusted date filters the API ignores.** `report_revenue_summary`,
  `report_appointment_summary` and `list_appointments` passed `startDate`/`endDate`
  to endpoints that accept and discard them, then presented the result as if the
  range had applied. Combined with a single 100-record fetch off an unstably
  ordered list, the same revenue question could return a different total on
  consecutive runs. Appointments now use `POST /appointment/search`, whose
  `where` filter works server-side; order reports page the full list and filter
  client-side.
- **Revenue was attributed by the wrong date.** `report_revenue_summary` now
  filters on `invoicedDate`, not `createdDate` — an order opened in one month
  and invoiced in the next belongs to the month it was invoiced, and orders
  never invoiced are excluded.
- **Canned-service line items were written with the wrong field names.** One
  shared allowlist was reused for all five line-item types. Shopmonkey ignores
  unknown body keys, applies its defaults and returns 200, so labor persisted at
  `hours: 1` and parts at `retailCostCents: 0` regardless of what was passed, and
  `update_*` corrections silently no-opped. Labor now sends `hours`/`rateCents`/
  `costRateCents`/`note` and parts `quantity`/`retailCostCents`/
  `wholesaleCostCents`/`note`. Reported with a live reproduction in
  [#1](https://github.com/AbbottDevelopments/shopmonkey-mcp-server/issues/1).
  Fee, subcontract and tire are deliberately left on the old allowlist — see
  *Known gaps*.
- **`search_customers_by_email` sent the wrong body shape**, the same bug as the
  phone variant. The endpoint takes `{ emails: [{ email }] }`.
- **The HTTP transport leaked on every request.** In stateless mode a fresh
  transport and `McpServer` are created per request; neither was closed, leaking
  a full tool registry per request for the life of the process.

### Added

- `add_service_to_order` — add a service to a work order, including copying a
  canned service template onto it via `fromCannedServiceId`
- `assign_technician` — assign a technician to labor line items, via the
  documented `labor_bulk` endpoint
- `list_labels`, `get_label`, `assign_label` — the Label resource
- `shopmonkeyRequestWithMeta` — preserves the response envelope's `meta` block,
  which carries the `hasMore` and `total` that list endpoints report and the
  previous client discarded
- `fetchAllRecords` — pages a list endpoint to exhaustion, terminating on
  `meta.hasMore` where available, de-duplicating by `id`, and reporting
  `truncated` when a safety cap is hit
- `isWithinDateRange` / `toDateRangeBoundary` — client-side date filtering, with
  a bare date treated as the whole day so ranges are inclusive at both ends
- Reports now return `truncated` (and revenue returns `scannedOrders`) so a
  partial answer is visible as one
- [CREDITS.md](CREDITS.md) and [docs/API-PROVENANCE.md](docs/API-PROVENANCE.md)

### Changed

- Tool count 64 → 69
- `docs/LIMITATIONS.md` rewritten. The previous "use tighter date ranges to stay
  within the 100-record limit" guidance was wrong — narrowing the range has no
  effect on what these endpoints return. Report ceiling is now 1000 records,
  reported via `truncated`.
- `docs/LIMITATIONS.md` and `docs/CAPABILITIES.md` no longer claim endpoints are
  "verified against the Shopmonkey REST API v3." No endpoint in this repo has
  been executed against a live account by the maintainers.
- `create_order` is no longer flagged as resting on an undocumented endpoint —
  Shopmonkey has since published `POST /order`. It remains unexecuted here.
- `PaginationParams.page` → `.skip`, matching what the tools have sent since
  `b396298`.

### Known gaps

- Still no API key. `GET /order/:orderId/service/:serviceId/labor` and
  `PUT /label/:labelId/assign` are field-reported but undocumented; `create_order`
  and several body schemas remain unexecuted. See `docs/LIMITATIONS.md`.
- `add_canned_service_fee`, `_subcontract` and `_tire` are still on the old
  shared field allowlist and are very likely wrong in the same way labor and
  parts were. Their schemas could not be verified, and guessing field names is
  what caused that bug, so they were left alone rather than changed on a hunch.
- `search_customers` ignores its `query` argument and `list_orders` ignores its
  `status` filter, both confirmed against a live account. Not fixed here — the
  correct request shape is unknown without an account to test against.
- Whether `GET /timeclock` honours date filters is untested.

## [1.0.0] — 2026-04-13

Initial release. 64 tools across 11 resource groups, dual stdio and Streamable
HTTP transports, retry with backoff, concurrency limiting, and multi-location
support.

Built from the published Shopmonkey documentation without access to an API key —
see [docs/API-PROVENANCE.md](docs/API-PROVENANCE.md).

⚠ The `v1.0.0` tag does not point at any commit on `master`. It resolves to
`2f96973`, which sits on an orphaned lineage left behind by a history rewrite —
`master` carries a twin of that commit (`7f46463`) with the same message and a
different hash. Checking out the tag therefore gets you code that diverged before
the nine commits that followed on master, including the fix for
`StreamableHTTPServerTransport` being unusable after its first request in
stateless mode. It also still contains `docs/CLIENT-CLARIFICATIONS.md`, removed
from master in `b350588`.

The tag has been left where it is rather than moved — it has been published since
April, and repointing a released tag is worse than documenting it. Use `v1.1.0`.

[1.1.1]: https://github.com/AbbottDevelopments/shopmonkey-mcp-server/compare/v1.1.0...v1.1.1
[1.1.0]: https://github.com/AbbottDevelopments/shopmonkey-mcp-server/compare/v1.0.0...v1.1.0
[1.0.0]: https://github.com/AbbottDevelopments/shopmonkey-mcp-server/releases/tag/v1.0.0
