# Live acceptance — 2026-12-14

Account: Northwest Motors (Shopmonkey, plan Clever). Run from CJ's signed-in Chrome on the MacBook on 2026-12-14,
finished by 3:27 PM CT, against `master` at 8e9ba76 (v3.0.0) plus the fixes in v3.0.1.

## Run 10: v4.2.0 with purchase-order receiving and returns, 10:11 to 10:18 PM CT

The full runner through the deployed server (commit a8e7f56, live at 10:07 PM CT), Google sign-in, run in Node by
`scripts/live-acceptance/drive-node.mjs` with `GAP_MS=1200` (MCP calls 1.2 s apart; one MCP call can make several
Shopmonkey calls, and a refused one is tried up to three times).

| Check | Result |
|---|---|
| `initialize` | Server 4.2.0 (title Shopmonkey), protocol `2025-11-25`, instructions sent (2,495 characters), capabilities prompts, resources and tools |
| `tools/list` | 167 tools |
| Protocol 2026-07-28 | `tools/list` 167 and `tools/call server_status` (4.2.0): pass |
| Prompts and resources | `prompts/list` lists the five prompts; `prompts/get board_review` returns its message; `resources/list` and `resources/read shopmonkey://catalog/summary`: pass |
| Read tools with no arguments | 28 of 28 pass |
| All 146 read routes | 112 answered (17 of them with an empty list or no data); 13 reached (the same 12 as run 9, plus `GET /brand`, refused by Shopmonkey's rate limit after 3 attempts: "the request was not run", so `GET /brand/:id` had no id and was skipped); 18 no record (one more than run 9: `GET /canned_service/:id`, because the account has no canned services now; the app's deleted-by list names CJ Vlady and Service Department, not this run); 2 not found; 1 refused by the plate check |
| Extras | 16 of 16 pass (the 10 of run 9, the 2 protocol 2026-07-28 calls and the 4 prompt and resource checks shown above); 4 of 4 bad requests refused before Shopmonkey; an undocumented body field refused |
| Write chain on test records | 62 of 62 pass; 20 of 20 confirm gates held first |
| Purchase order on the test part line | Manual draft PO created under a real vendor (note "MCP acceptance"); `receive_purchase_order` received 2 of 2 with invoice MCP-ACC-1: status Fulfilled, answer verified with no differences, read back with its number, note and vendor unchanged (no rename, unlike run 6) |
| Part return and core return on the test line | Each created with `create_part_return`, moved to Returned, then Refunded with credit memo MCP-ACC-CM-1 and method Credit through `update_part_return`, read back, and deleted with `delete_part_return` after its confirm gate. Shopmonkey left `vendorId` empty on both: the test line had only a PO link, no vendor of its own, and Shopmonkey does not take the vendor from the PO |
| Cleanup | Test order, customer, vehicle, webhook, inspection, purchase order and both returns gone (404) |

## Run 9: the whole suite on v4.0.1 (SDK v2), 9:02 to 9:09 PM CT

The full runner through the deployed server, Google sign-in, from the cloud workspace, run in Node by
`scripts/live-acceptance/drive-node.mjs` with `GAP_MS=1200` (calls 1.2 s apart), right after the v4.0.1 deploy (commit
b6073be, live at 9:02 PM CT).

| Check | Result |
|---|---|
| `initialize` (2025 era) | Server 4.0.1, protocol `2025-11-25`: the way Claude and ChatGPT connect today |
| Protocol 2026-07-28 on the same endpoint | `tools/list` 164 tools and `tools/call server_status` (version 4.0.1), no initialize, per-request envelope: pass |
| `tools/list` | 164 tools |
| Read tools with no arguments | 28 of 28 pass |
| All 146 read routes | 115 pass; 12 reached (9 shared-inventory and transfer features off in this account, 2 TPI scan reads answering 403 `API-472811`, which means a feature or a permission the key lacks, and the known `core_charge` timeout); 16 no record; 2 not found (built-in role, probe webhook id); 1 refused by the MCP's own plate check |
| Extras | 12 of 12 pass (help center table of contents, search in English and Spanish, one article read, web-app routes listed, PO route without `externalNumber`, include with lines, orderby, part-return read, `server_status`, both 2026-07-28 calls); 4 of 4 bad requests refused before Shopmonkey (empty and null return bodies, `externalNumber`, a malformed `include` key) |
| Undocumented body field | Refused |
| Write chain on test records | 48 of 48 pass; 17 of 17 confirm gates held first |
| Cleanup | order, customer, vehicle, webhook and inspection all gone (404) |
| `keyRefused` | stayed false through the TPI scan 403s: the 4.0.1 rule held live |

Claude's own Shopmonkey connector (added in Claude's settings) called `server_status` on the same deployment at
9:04 PM CT (`startedAt` 03:02:02 UTC, `uptimeSeconds` 163): 164 tools registered and listed, 678 web-app routes
(351 reads), 140 never called, `keyRefused` false, no cool-down. That is the Claude client receipt.

## Run 8: the web app's own read routes (v3.7.0), 8:50 to 8:58 PM CT

Through the deployed server, Google sign-in, from the cloud workspace, calls 1.2 s apart, reads only (the answers' shapes
were kept, never their data). The routes come from the census of the web app's code (build 5fea45ca); ids for by-id
routes came from the list routes the census names.

| Result | Routes | What it means |
|---|---:|---|
| Answered with data | 89 | e.g. billing plans and add-ons, audit-log filters and `POST /audit_log/search`, deleted-record lists, inventory batches, cash drawers, customer credits, transactions and warranties, payment disputes, integration status (PartsTech, Nexpart, RepairLink, ALLDATA, Carfax), release notes, webhook logs, `POST /vehicle/search`, `POST /vendor/search` |
| Served, answered with a refusal of its own | 79 | a required parameter not sent, QuickBooks Online or BackOffice not connected, or no record for the id tried: the route is open to the API key |
| Refused to the API key (403) | 85 | the app serves these only to a user signed in to the app: marketing campaigns and segments, chatbot and AI assistant, company and location-group settings, EDS, parts of MOTOR, some reports |
| Route not found | 4 | two MOTOR taxonomy calls, the company image and the location logo |
| Not called | 94 | no id to call them with (QuickBooks references, HQ records, a few nested lists) |
| Customer portal | 19 | refused by the server by design; nothing sent |

So 168 of the 257 app-only reads that were called are open to the API key. The 85 that answer 403 stay reachable only in
the signed-in app (route 2 of the operator skill, with the owner present). Each route's result is in
`src/catalog/webapp-census.generated.ts` (`live`), shown by `get_api_route`.

## Run 7: the whole end-to-end suite again on v3.5.1, 8:15 to 8:22 PM CT

The full runner (`scripts/live-acceptance`, extras phase added) through the deployed server, Google sign-in, from the
cloud workspace, calls 1.2 s apart. One sign-in, one token, seven minutes.

| Check | Result |
|---|---|
| `initialize` | Server 3.5.1, protocol `2025-11-25` (the newest the SDK speaks; the runner asked for it) |
| `tools/list` | 163 tools; write tools, the 4 catalog tools and 3 scoped report tools listed |
| Read tools with no arguments | 28 of 28 pass |
| All 146 read routes | 115 pass. 12 reached: 11 features off in this account (shared inventory, inventory transfers, TPI scans) and the known provider timeout on `GET /workflow/core_charge`. 16 no record to read, 2 not found (a built-in role, the probe webhook id), 1 refused by the MCP's own check (no plate on the sampled vehicle; the plate route passed in run 5) |
| Help center | Table of contents, search in English and Spanish (10 hits each), one article read in full |
| `include` and `orderby` | Orders with services, labor and part lines, customer and vehicle in one call; `orderby` as an object |
| Web-app read | `get_part_return` on the first return from `POST /part_return/search`: pass |
| Validator refusals (never sent to Shopmonkey) | 4 of 4: empty body and a null on `update_part_return`, `externalNumber` on `update_purchase_order`, a malformed `include` key |
| Undocumented body field | Refused |
| Write chain on test records | 48 of 48 pass; 17 steps that need `confirm` were refused without it first; services read back with every changed line; pricing totals returned |
| Cleanup | Test order, customer, vehicle, webhook and inspection all gone (404) |
| Found | `search_api_routes` ignored a misspelled argument (`query` instead of `text`) and listed all 394 routes. Fixed in 3.6.0 (catalog, workflow, help and status tools) and 3.7.0 (the 56 legacy tools): every tool refuses arguments its schema does not list |

## Run 6: web-app routes and include (v3.5.0), 7:37 PM CT

Through the deployed server, Google sign-in, from the cloud workspace (calls 1.2 s apart).

| Check | Result |
|---|---|
| `GET /order` with `include` | Pass. `{"services":{"include":{"labors":true,"parts":true,"fees":true,"subcontracts":true,"tires":true}},"vehicle":true,"customer":true}` returns each order with its services, lines, vehicle and customer in one call (orders 5778 to 5782). `{"services":{"labors":true}}` returns services without lines: the nested `include` is needed |
| `GET /part_return/:id` | Pass with the API key (return 0346c555…, CoreReturn, Ready, USD 22.00) |
| `PUT /purchase_order/:id` | Reaches Shopmonkey with the API key. `externalNumber: "BT743294"` on PO 9631 (Parts Authority, USD 127.24, receipt BT743294 for the same amount) changed the PO's shown number from 9631 to BT743294; cleared within two minutes (`externalNumber: ""`), number 9631 again, lines and status unchanged. 3.5.1 drops `externalNumber` from the route |
| `PUT /part_return/:id`, `POST /message/internal` | Not run: no return had evidence for a status change in this run, and internal notes are held while CJ's send-nothing hold is on (they can notify staff) |

## Run 5: plate, core charges and the orderby format (v3.3.1), 6:55 PM CT

Through the deployed server, Google sign-in, from the cloud workspace driver (calls 1.2 s apart). Fixes in 3.3.2.

| Check | Result |
|---|---|
| `GET /vehicle/license_plate/US/TEST123`, `lookup_vehicle_by_plate` | Shopmonkey answered success with no data (it is a validator, like the VIN route) and 3.3.1 reported a failed read. 3.3.2 answers "accepted" |
| `GET /order` with `orderby` | `createdDate desc` refused (API-2aff8c "Unable to parse orderby"); `{"createdDate":"desc"}` gives order 5797 (newest), `{"createdDate":"asc"}` gives order 1017 (oldest). `GET /workflow/part` takes the same JSON form |
| Checked on the deployed 3.3.2, 7:03 PM CT | Plate: catalog read and `lookup_vehicle_by_plate` answer "accepted" (`US-IL` is sent as `US`; the catalog refuses `US-IL` before calling Shopmonkey). `orderby` as an object gives the newest order, 5797. 159 tools |
| `GET /workflow/core_charge` | Every filter refused with ORM-c8f935 "Unsupported filter key": `ids`, `id`, `status`, `orderId`, `partId`, `vendorId`, `referenceId`, `createdDate`, `amountCents`, `workflowStatusId`, `locationId`, `companyId`. With no filter (limit 1, JSON orderby) it times out. The route cannot be used on this account; a Shopmonkey defect |

## Run 4: the help center and the remaining read routes (v3.3.0), 6:49 PM CT

Through the deployed server, Google sign-in, from a small driver in the cloud workspace (Shopmonkey calls 1.2 s
apart).

| Check | Result |
|---|---|
| Server | 3.3.0, 159 tools |
| `list_help_center` | 14 categories, 51 sections; listing every section gave 356 article ids, exactly the ids in the help center's public sitemap (none missing, none extra) |
| `get_help_article` | All 356 articles read through the MCP, 1.23 million characters. 351 came back with text; 5 are a video and nothing else (Quote to Cash, four payment webinars) and came back empty, so 3.3.1 keeps the video address. Checked on the deployed 3.3.1 at 6:47 PM CT: all 5 return their Vimeo address, so 356 of 356 articles come back with content |
| `search_help_center` | English ("labor matrix" → Add a Labor Matrix, "core return" → Track Core Returns), Spanish ("matriz de precios" → Agregar una matriz de precios, read in full) and French ("inspection" → Effectuer des inspections) |
| Vehicle lookups | years (132) → makes for 2018 (47) → models (6) → submodels → full vehicle: all pass with vehicle group `LightDuty` |
| `GET /vehicle/vin/:vin`, `lookup_vehicle_by_vin` | Pass (3.2.1 fix): "Shopmonkey accepted the VIN" |
| `GET /purchase_order/cart/order` | Pass with `provider: ["PartsTech"]` |
| `POST /inventory_part/sku_exists`, `POST /inventory_tire/sku_exists` | Pass (3.2.1 fix): no part or tire with that SKU |
| `GET /workflow/core_charge` | Timed out at Shopmonkey again (30 s, three tries), as in every run: a provider problem with this route on this account. Run 5 found that it also refuses every filter key |

`GET /vehicle/license_plate/:region/:plate` was not repeated here: none of the 15 newest orders' vehicles has a plate
on file. Run 5 showed that a plate on file is not needed (the route validates any value) and that the read failed on
3.3.1; fixed in 3.3.2.

With runs 1 to 4, every documented read route has answered; the ones that do not pass are features switched off in
this account, records the account does not have, or the core-charge route that Shopmonkey itself does not answer.

## Run 3: the deployed server after the fixes (v3.2.0), 6:12 PM CT

Same runner and route plan as run 2, through the deployed Railway server with Google sign-in as cj@nw-motors.com.
The runner ran from the cloud workspace instead of a browser tab (something on the Mac kept closing Chrome windows);
Chrome was used only for the Google sign-in and the consent page. Calls were spaced 1.2 s apart.

| Step | Result |
|---|---|
| Sign-in | Google → consent page (Allow) → code → token; server answered 3.2.0 |
| `tools/list` | 159 tools, including the 3 help center tools |
| Read tools with no arguments | 28 of 28 pass, including the three searches and `list_roles` fixed in 3.2.0 and `list_help_center` (first attempt, unpaced) |
| All 146 read routes | 106 pass. 21 reached: 13 features off in this account (shared inventory, inventory transfers, TPI scans), 1 provider timeout (`GET /workflow/core_charge`, as in run 1), and 7 runner inputs (vehicle group, plate, PartsTech list) that passed in run 1 with the right inputs. 16 no record to read, 2 not found (a built-in role, a probe webhook id), 1 refused by the MCP's own check (no plate on the sampled vehicle). No timeouts |
| Undocumented field | Refused before sending |
| Writes on test records | **48 of 48 pass**: customer, email, vehicle, mileage, order, service, labor, part, fee, sublet, tire (add, change, read back, delete), pricing, label, column move, authorization, inspection and item, clock in and out, time entry delete, webhook create, change and delete, then order, vehicle and customer deleted |
| Confirm gates | 17 of 17 refused without `confirm: true` |
| Cleanup | Order, customer, vehicle, webhook and inspection each read back as `Resource not found` |

The first attempt of this run (unpaced) hit Shopmonkey's rate limit with `Retry-After` of about 50 seconds; 3.2.0
then failed fast with "the request was not run", and nothing was written (the test customer was never created). The
limit is not published by Shopmonkey; bulk runs need pacing.

Found by this run and fixed in 3.2.1: VIN validation (`GET /vehicle/vin/:vin`) answers `success` alone when it
accepts a VIN, as documented, and an unknown SKU answers with no match; the MCP reported both as failed reads.

## Run 2: through the deployed server with Google sign-in (v3.1.1), 5:46 PM CT

The same checks, this time as MCP calls to the deployed Railway server, the way Claude and ChatGPT reach it. The
runner (`scripts/live-acceptance/e2e-runner.template.js`) registered a client, signed in through Google as
cj@nw-motors.com, got the consent page, and used the server's own token for every call. So this run also covers the
server's client layer: retries, envelope checks, confirm gates and scope checks.

| Step | Result |
|---|---|
| Sign-in | Google → consent page → code → token; server answered `shopmonkey-mcp-server` 3.1.1 |
| `tools/list` | 156 tools, write tools and the 3 scoped report tools visible |
| Read tools with no arguments | 27: 23 pass, 4 reached (3 searches sent no body, `list_roles` refused built-in roles; both fixed in 3.2.0) |
| All 146 read routes | 102 pass, 20 reached (features off in the account, provider validation), 17 no record to read, 2 not found, 4 timeouts during the rate limit, 1 refused by the MCP's own check (no plate on the sampled vehicle) |
| Undocumented field | Refused before sending |
| Writes on test records | 33 pass, with read-back: labor 2 h, part qty 2, fee 200¢, sublet 6000¢, tire qty 2, service note, pricing totals, label, column move, authorization, inspection and item add/update/delete |
| Confirm gates | 14 of 14 refused without `confirm: true` |
| Rate limit | From the clock-in on, Shopmonkey answered 429; the server then refused to resend writes ("outcome uncertain"), so 11 steps did not run. Fixed in 3.2.0: a 429 means the request was not run, so writes wait and retry |

Cleanup was finished through the same MCP right after, with a second Google sign-in: labor, part, fee, sublet, tire
and service removed, order #5796, its vehicle and the test customer deleted (each read back as `Resource not found`).
The clock-in and the test webhook never ran (no timesheet on the order with `where.orderId.equals`, no webhook
besides DexDMS). Payments and customer messages were left out of this run.

Also seen live: ChatGPT reconnected through Google sign-in at 5:32 PM CT, a minute after the switch, and its old
password-era token was refused at refresh, as designed.

## Run 1: requests shaped by the MCP, sent from the Shopmonkey tab (v3.0.0)

## Method

The owner asked for a full live confirmation of reads and writes, including a test payment on test records, and
approved it in chat on 2026-12-14 ("do everything yourself, bring it to ideal", in reply to that plan).

The route, method, path template, query and body of every request were produced and checked by the MCP's own
`buildRequest` from the generated catalog (with placeholder IDs); the in-page runner then filled in the real IDs
and sent the requests from the signed-in `app.shopmonkey.cloud` tab with that tab's session token. The token never
left the page, and only verdicts came back. This tests the documented routes and the request shapes the MCP
produces against the live API. It does not run the server's own client layer (retry rules, envelope checks,
confirm and scope gates); those are covered by the fixture tests. Scripts: `scripts/live-acceptance/`.

## Reads: all 146 documented read routes

| Verdict | Routes | Meaning |
|---|---:|---|
| Pass | 118 | 2xx with `success: true` |
| Reached | 12 | The route answered with a coded refusal: a feature that is off in this account, or a provider quirk |
| No data | 15 | The account has no record of that kind to read |
| Timeout | 1 | Provider gave no answer in 40 s (504) |

No route answered `Route ... not found`: every documented read route exists.

<details><summary>Every read route</summary>

| Route | Verdict | Note |
|---|---|---|
| `GET /appointment` | Pass |  |
| `GET /appointment/:id` | Pass |  |
| `POST /appointment/search` | Pass |  |
| `GET /brand` | Pass |  |
| `GET /brand/:id` | Pass |  |
| `GET /brand/template` | Reached | account: shared inventory is off (400 API-67d396) |
| `GET /brand/template/:id` | No data | the account has no such record |
| `GET /canned_service` | Pass |  |
| `GET /canned_service/:id` | Pass |  |
| `GET /company/:id` | Pass |  |
| `GET /company/:id/config` | Pass |  |
| `GET /customer/:id` | Pass |  |
| `GET /customer/:id/order` | Pass |  |
| `GET /customer/:id/vehicle` | Pass |  |
| `GET /customer/:parentId/deferred_service` | Pass |  |
| `POST /customer/email/search` | Pass |  |
| `POST /customer/phone_number/search` | Pass |  |
| `POST /customer/search` | Pass |  |
| `GET /inspection` | Pass |  |
| `GET /inspection_template` | Pass |  |
| `GET /inspection_template/:id` | Pass |  |
| `GET /inspection_template/item/:parentId/status_detail/:id` | No data | the account has no such record |
| `GET /inspection/:id` | Pass |  |
| `GET /inspection/item` | Pass |  |
| `GET /inspection/item/:id` | Pass |  |
| `GET /inspection/item/quicknote` | Pass |  |
| `POST /integration/payment/search` | Pass |  |
| `GET /inventory_category` | Pass |  |
| `GET /inventory_category/:id` | Pass |  |
| `GET /inventory_category/template` | Reached | account: shared inventory is off (400 API-67d396) |
| `GET /inventory_category/template/:id` | No data | the account has no such record |
| `GET /inventory_fee` | Pass |  |
| `GET /inventory_fee/:id` | Pass |  |
| `POST /inventory_fee/search` | Pass |  |
| `GET /inventory_labor` | Pass |  |
| `GET /inventory_labor/:id` | No data | the account has no such record |
| `POST /inventory_labor/search` | Pass |  |
| `GET /inventory_part/:id` | Pass |  |
| `GET /inventory_part/:sku/availability` | Pass | with a part that has a SKU (probe) |
| `POST /inventory_part/search` | Pass |  |
| `POST /inventory_part/sku_exists` | Pass |  |
| `GET /inventory_part/template/:id` | No data | the account has no such record |
| `POST /inventory_part/template/search` | Reached | account: shared inventory is off (400 API-67d396) |
| `GET /inventory_tire/:id` | No data | the account has no such record |
| `GET /inventory_tire/:sku/availability` | No data | the account has no such record |
| `POST /inventory_tire/search` | Pass |  |
| `POST /inventory_tire/sku_exists` | Pass |  |
| `GET /inventory_tire/template` | Reached | account: shared inventory is off (400 API-67d396) |
| `GET /inventory_tire/template/:id` | No data | the account has no such record |
| `POST /inventory_tire/template/search` | Reached | account: shared inventory is off (400 API-67d396) |
| `GET /inventory_transfer/:id` | No data | the account has no such record |
| `GET /inventory_transfer/:transferId/item` | No data | the account has no such record |
| `POST /inventory_transfer/search` | Reached | account: inventory transfers are off (400) |
| `GET /label` | Pass |  |
| `GET /label/:id` | Pass |  |
| `GET /labor_matrix` | Pass |  |
| `GET /labor_matrix/:id` | Pass |  |
| `GET /labor_rate` | Pass |  |
| `GET /labor_rate/:id` | Pass |  |
| `GET /line_item_assignment` | Pass |  |
| `GET /message` | Pass |  |
| `GET /message_template` | Pass |  |
| `GET /message_template/:id` | Reached | 404 "Resource not found" for every listed template id (provider quirk) |
| `GET /message_thread_metadata` | Pass |  |
| `GET /message_thread_metadata/:id` | Pass |  |
| `GET /message/:id` | Pass |  |
| `GET /order` | Pass |  |
| `GET /order/:id` | Pass |  |
| `GET /order/:id/authorization` | Pass |  |
| `GET /order/:id/pdf` | Pass |  |
| `GET /order/:orderId/part` | Pass |  |
| `GET /order/:orderId/part/summary` | Pass |  |
| `GET /order/:orderId/service` | Pass |  |
| `GET /order/:orderId/tire` | Pass |  |
| `GET /order/:orderId/tire/summary` | Pass |  |
| `POST /part_return/search` | Pass |  |
| `POST /part/compatible_options` | Pass |  |
| `GET /payment_term` | Pass |  |
| `GET /payment_term/:id` | Pass |  |
| `GET /payment_type_config` | Pass |  |
| `GET /payment_type_config/available` | Pass |  |
| `GET /pricing_matrix` | Pass |  |
| `GET /pricing_matrix/:id` | Pass |  |
| `GET /pricing_matrix/template` | Reached | account: shared inventory is off (400 API-67d396) |
| `GET /pricing_matrix/template/:id` | No data | the account has no such record |
| `GET /purchase_order` | Pass |  |
| `GET /purchase_order/:id` | Pass |  |
| `GET /purchase_order/:id/activity` | Pass |  |
| `GET /purchase_order/:id/pdf` | Pass |  |
| `GET /purchase_order/cart/order` | Pass | provider as repeated keys (fixed in this release) |
| `GET /purchase_order/cart/swap` | Pass |  |
| `POST /purchase_order/search` | Pass |  |
| `GET /referral_source` | Pass |  |
| `GET /referral_source/:id` | Pass |  |
| `GET /role` | Pass |  |
| `GET /role_notification_config` | Pass |  |
| `GET /role/:id` | Pass | company role; built-in roles answer 404 |
| `GET /statement/:id` | No data | the account has no such record |
| `GET /statement/:parentId/order` | No data | the account has no such record |
| `POST /statement/search` | Pass |  |
| `GET /tax_config` | Pass |  |
| `GET /tax_config/:id` | Pass |  |
| `GET /timesheet` | Pass |  |
| `GET /timesheet/:id` | Pass |  |
| `POST /timesheet/search` | Pass |  |
| `GET /timesheet/user` | Pass |  |
| `GET /timesheet/user/detail` | Pass |  |
| `GET /tire_model` | Pass |  |
| `GET /tire_model/:id` | Pass |  |
| `GET /tire_model/template` | Reached | account: shared inventory is off (400 API-67d396) |
| `GET /tire_model/template/:id` | No data | the account has no such record |
| `GET /tpi_scan` | Reached | account: TPI not included (403) |
| `GET /tpi_scan/inspection` | Reached | account: TPI not included (403) |
| `GET /user` | Pass |  |
| `GET /user/:id` | Pass |  |
| `GET /user/:id/notification_config` | Pass |  |
| `GET /user/me` | Pass |  |
| `GET /vehicle/:id` | Pass |  |
| `GET /vehicle/:id/image` | Pass |  |
| `GET /vehicle/:id/order` | Pass |  |
| `GET /vehicle/:parentId/deferred_service` | Pass |  |
| `GET /vehicle/:parentId/engine_log` | Pass |  |
| `GET /vehicle/:parentId/mileage` | Pass |  |
| `GET /vehicle/:parentId/order_detail` | Pass |  |
| `GET /vehicle/:parentId/owners` | Pass |  |
| `GET /vehicle/:parentId/tire_pressure_log` | Pass |  |
| `GET /vehicle/:region/:vehicleGroup/:year/:makeId/:modelId/:submodelId?` | Pass | with vehicleGroup LightDuty (probe) |
| `GET /vehicle/license_plate/:region/:plate` | Pass | as recorded on 3.0.1; run 5 found 3.3.1 reports the validator's empty success as a failure (fixed in 3.3.2) |
| `GET /vehicle/makes/:region/:vehicleGroup/:year` | Pass | with vehicleGroup LightDuty (probe) |
| `GET /vehicle/models/:region/:vehicleGroup/:year/:makeId` | Pass | with vehicleGroup LightDuty (probe) |
| `GET /vehicle/submodels/:region/:vehicleGroup/:year/:makeId/:modelId` | Pass | with vehicleGroup LightDuty (probe) |
| `GET /vehicle/vin/:vin` | Pass |  |
| `GET /vehicle/years/:region/:vehicleGroup` | Pass | with vehicleGroup LightDuty (probe) |
| `GET /vendor` | Pass |  |
| `GET /vendor/:id` | Pass |  |
| `GET /vendor/template` | Reached | account: shared inventory is off (400 API-67d396) |
| `GET /vendor/template/:id` | No data | the account has no such record |
| `GET /webhook/:id` | Pass | with a real webhook id |
| `GET /workflow` | Pass |  |
| `GET /workflow_status` | Pass |  |
| `GET /workflow_status/:id` | Pass |  |
| `GET /workflow/:id` | Pass |  |
| `GET /workflow/core_charge` | Timeout | provider 504 / no answer in 40 s, twice |
| `GET /workflow/list/:statusId` | Pass |  |
| `GET /workflow/part` | Pass |  |
| `GET /workflow/tire` | Pass |  |

</details>

## Writes: 49 write routes on test records

A test customer, vehicle and order were created, changed and removed. The customer never had a phone; an
`example.com` email was added and deleted before the order existed, so no notification could reach anyone. After each line-item update the service was read back: labor hours, part and tire
quantities, the fee amount, the sublet price and the service note all held the new values. Everything was
soft-deleted at the end and no longer reads back (404); no time clock was left open. Soft-deleted records stay in
Shopmonkey's database, and the test order used one order number.

| Route | Result |
|---|---|
| `POST /customer` | Pass: create test customer |
| `PUT /customer/:id` | Pass: update |
| `POST /customer/:id/email` | Pass: add email |
| `PUT /customer/:id/email/:emailId` | Pass: update email |
| `DELETE /customer/:id/email/:emailId` | Pass: delete email |
| `POST /vehicle` | Pass: create test vehicle |
| `PUT /vehicle/:id` | Pass: update |
| `POST /vehicle/:id/mileage` | Pass: add mileage log |
| `DELETE /vehicle/:id/mileage/:mileageLogId` | Pass: delete mileage log |
| `POST /order` | Pass: create test order |
| `PUT /order/:id` | Pass: update |
| `POST /order/:orderId/service` | Pass: add service |
| `PUT /order/:orderId/service/:id` | Pass: update service |
| `POST /order/:orderId/service/:serviceId/labor` | Pass: add labor |
| `PUT /order/:orderId/service/:serviceId/labor/:id` | Pass: update labor (read back: new value stored) |
| `DELETE /order/:orderId/service/:serviceId/labor/:id` | Pass: delete labor |
| `POST /order/:orderId/service/:serviceId/part` | Pass: add part |
| `PUT /order/:orderId/service/:serviceId/part/:id` | Pass: update part (read back: new value stored) |
| `DELETE /order/:orderId/service/:serviceId/part/:id` | Pass: delete part |
| `POST /order/:orderId/service/:serviceId/fee` | Pass: add fee |
| `PUT /order/:orderId/service/:serviceId/fee/:id` | Pass: update fee (read back: new value stored) |
| `DELETE /order/:orderId/service/:serviceId/fee/:id` | Pass: delete fee |
| `POST /order/:orderId/service/:serviceId/subcontract` | Pass: add subcontract |
| `PUT /order/:orderId/service/:serviceId/subcontract/:id` | Pass: update subcontract (read back: new value stored) |
| `DELETE /order/:orderId/service/:serviceId/subcontract/:id` | Pass: delete subcontract |
| `POST /order/:orderId/service/:serviceId/tire` | Pass: add tire |
| `PUT /order/:orderId/service/:serviceId/tire/:id` | Pass: update tire (read back: new value stored) |
| `DELETE /order/:orderId/service/:serviceId/tire/:id` | Pass: delete tire |
| `POST /order/:id/calculated_pricing` | Pass: totals returned |
| `PUT /label/:id/assign` | Pass: label on order |
| `PUT /order/:id/move` | Pass: board column change |
| `POST /order/:id/authorization` | Pass: service approved in person |
| `POST /inspection` | Pass: create inspection |
| `POST /inspection/:id/item` | Pass: add item |
| `PUT /inspection/:id/item/:itemId` | Pass: update item |
| `DELETE /inspection/:id/item/:itemId` | Pass: delete item |
| `DELETE /inspection/:id` | Pass: delete inspection |
| `POST /integration/payment/manual/charge` | Pass: 1 cent, needs provider: "Manual" (the script's first attempt without it got 400 and recorded nothing; passed in the follow-up step) |
| `DELETE /integration/payment/manual/:id` | Pass: payment gone from search (follow-up step) |
| `POST /timesheet/clock_in` | Pass: entry in data.current |
| `PUT /timesheet/:id/clock_out` | Pass: closed (follow-up step; the script misread the id from `data.current`) |
| `DELETE /timesheet/:id` | Pass: removed; no open clock left (follow-up step) |
| `POST /webhook` | Pass: disabled, example.com |
| `PUT /webhook/:id` | Pass: update |
| `DELETE /webhook/:id` | Pass: delete |
| `DELETE /order/:orderId/service/:id` | Pass: delete service |
| `PATCH /order/:id/:action` | Pass: delete (script), undelete and delete again (follow-up payment step) |
| `PATCH /vehicle/:id/:action` | Pass: soft delete |
| `PATCH /customer/:id/:action` | Pass: soft delete |

## Fixed because of this run (v3.0.1)

- `create_payment` and `POST /integration/payment/manual/charge`: the API requires `provider: "Manual"`, which the
  reference does not publish. `create_payment` now sends it; the first attempt without it was refused (400) and
  recorded nothing.
- List query values (`provider` on `GET /purchase_order/cart/order`) were sent as JSON; the API expects repeated
  keys. Fixed for every route.

## Facts the reference does not state (shown by `get_api_route` as `liveNote`)

- `vehicleGroup` is `LightDuty` for cars and light trucks.
- `POST /timesheet/clock_in` returns the new entry as `data.current`; `POST /order/:id/authorization` returns
  `data.authorization` and `data.order`.
- Timesheet search filters use operators: `where.orderId.equals`, `where.technicianId.in`.
- An unknown route answers `Route GET:/v3/... not found`; `Resource not found` means a missing record.
- `GET /location` and `GET /webhook` (used by `list_locations` and `list_webhooks`) are not in the reference
  but work.

## Not covered live

- 12 reads blocked by account features or a provider quirk, 15 reads with no record to read, and
  `GET /workflow/core_charge` (provider timeout).
- 195 of the 244 write routes in the catalog were not executed live: settings, users, roles, inventory, tax, pricing
  matrices, statements, messages and other company-wide records. Changing them in the live shop to prove a route
  is not worth the risk; they are covered by the documented contract and the fixture tests only.
