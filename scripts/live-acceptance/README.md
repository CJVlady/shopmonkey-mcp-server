# Live acceptance

Runs the MCP's own requests against a real Shopmonkey account without moving the API key: the requests are
built by `buildRequest` from the generated catalog, then executed inside a signed-in `app.shopmonkey.cloud`
tab with that tab's own session token, which never leaves the page.

1. `npm run build`
2. `node scripts/live-acceptance/gen-reads.mjs` writes `runner-reads.js` (every documented read route:
   GET plus search and lookup POSTs; IDs for detail routes come from the list answers).
3. Paste `runner-reads.js` into the browser console of the signed-in tab (or run it through Claude in Chrome),
   then read `window.__acc` (`res` holds a verdict per route; `_data` stays in the page).
4. Writes: `node scripts/live-acceptance/gen-writes.mjs` writes `runner-writes.js`. It creates a test customer,
   vehicle and order with no email or phone, exercises 49 write routes on them (including a 1-cent manual
   payment that is deleted right away) and soft-deletes everything at the end. Run it only with the owner's
   approval. Results land in `window.__w.out`. The purchasing chain (below) is skipped here: it goes through MCP tools
   that read before they write.

5. End to end through the deployed server (it writes test records, so run it only with the owner's approval): run steps 2 and 4's generators, then
   `node scripts/live-acceptance/gen-e2e.mjs` writes `runner-e2e.js`. Open `<server>/health` in a browser, run
   `runner-e2e.js` there and click the button it shows: the server's own login page opens in a popup, the owner
   enters the owner password, and the runner takes the code at once (codes live 60 seconds). Every check then
   runs as an MCP call through the deployed server: `initialize`, `tools/list`, every read tool that needs no
   arguments, every read route (through its named tool where one exists, else `get_api_data`), the extras (help center in English and Spanish, catalog search with web-app routes, an include pull of
   orders with their lines, the orderby object, a web-app read of a part return, four bodies the validator must refuse
   before they reach Shopmonkey, `server_status` when the server lists it, the negotiated protocol version, and `tools/list` plus `tools/call` over protocol 2026-07-28 on the same endpoint), a refused
   request with an undocumented field, and the write chain without the payment steps (through the named tool
   where one exists, else `execute_api_write`). The chain includes purchasing on the test order (14 steps): a manual
   draft PO for the test part line under the first active vendor (`POST /purchase_order`, note "MCP acceptance"),
   `receive_purchase_order` for the full quantity with a test invoice number, a read-back of the PO, then a part return
   and a core return one after the other (`create_part_return`, `update_part_return` to Returned and to Refunded with
   credit memo `MCP-ACC-CM-1`, a read-back, `delete_part_return`), and `DELETE /purchase_order/:id`, before the line and
   order cleanup. The test PO takes the next number in the shop's PO sequence and is filed under a real vendor: if
   Shopmonkey refuses its delete, it stays in that vendor's history (note "MCP acceptance", status Fulfilled) until it
   is deleted in the app, and the cleanup check reports it as still present. Every step that needs `confirm` is sent once without it and
   must be refused (`gate: GATED`) before it is sent with it. The access token stays in the page; results land
   in `window.__e2e` (in Node: `drive-node.mjs` runs the same runner and writes `result.json`; `orphanRisk` lists any create step that timed out, so its record may exist without an ID:
   search Shopmonkey for "MCP acceptance"). This is live acceptance, not the read-only deployment acceptance in
   STANDALONE-BRIDGE.md, and the browser client it registers is not a Claude or ChatGPT receipt.

Verdicts: PASS (2xx and `success: true`), REACHED (the route answered with a coded refusal such as a feature
that is off in the account), SKIPPED (the account has no record to read), ERROR or TIMEOUT (provider failure).
An unknown route answers `Route GET:/v3/... not found`; `Resource not found` means the route exists and the
record does not. Results of the last run: `docs/LIVE-ACCEPTANCE.md`.
