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
   approval. Results land in `window.__w.out`.

Verdicts: PASS (2xx and `success: true`), REACHED (the route answered with a coded refusal such as a feature
that is off in the account), SKIPPED (the account has no record to read), ERROR or TIMEOUT (provider failure).
An unknown route answers `Route GET:/v3/... not found`; `Resource not found` means the route exists and the
record does not. Results of the last run: `docs/LIVE-ACCEPTANCE.md`.
