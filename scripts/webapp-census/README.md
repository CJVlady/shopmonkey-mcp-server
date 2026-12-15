# Web app route census

Finds every `/v3` route the Shopmonkey web app (app.shopmonkey.cloud) calls, by reading its JavaScript as text.
The bundle is never run: every script here reads files with `python3 -I` and only parses them.

1. Download the app's chunks into an empty folder (the same chunks `scripts/webapp-drift.mjs` reads: index.html,
   `_buildManifest.js` and the chunks they name). Note the build id.
2. `python3 -I scripts/webapp-census/analyze.py <chunks folder> raw.json`
3. `CENSUS_BUILD=<build id> python3 -I scripts/webapp-census/final.py raw.json src/catalog/routes.generated.ts src/catalog/webapp-routes.ts <out folder> <chunks folder>`
   writes `routes.json` (every route with method, path, area, purpose, certainty and the flags `never_automate`,
   `confirm_first`, `post_used_as_read`), `summary.md` and `probe-plan.json` (the reads to probe live, in order).
4. `node scripts/generate-webapp-census.mjs <out folder>/routes.json [live.json]` writes
   `src/catalog/webapp-census.generated.ts`. `live.json` holds what a live probe through the server found.

Run it when the `webapp-drift` issue opens (the weekly check found new or removed paths), then the tests, then a
live probe of the new routes. Customer data never enters this folder: the census reads code, not records.
