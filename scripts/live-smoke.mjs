#!/usr/bin/env node
// Read-only live check against a real Shopmonkey account. Calls every documented
// read route that needs no record ID (GET lists and POST searches, one row each)
// and reports what the API answered. It never calls a write route.
// Run it inside the deployed service (`railway ssh`, then `node scripts/live-smoke.mjs`), where the key is
// already injected. Never copy the key into GitHub, chat or a file to run it.
//
//   npm run build && npm run smoke:live
import { ROUTES, routeAccess } from '../dist/catalog/index.js';

const key = process.env.SHOPMONKEY_API_KEY;
if (!key) { console.error('SHOPMONKEY_API_KEY is required'); process.exit(2); }
const base = (process.env.SHOPMONKEY_BASE_URL ?? 'https://api.shopmonkey.cloud/v3').replace(/\/+$/, '');

const targets = ROUTES.filter(r => routeAccess(r) === 'read' && r.pathParams.length === 0 && !r.query.some(q => q.required));
const results = [];
for (const route of targets) {
  const url = new URL(base + route.path);
  const init = { method: route.method, headers: { Authorization: `Bearer ${key}` } };
  if (route.method === 'GET' && route.query.some(q => q.name === 'limit')) url.searchParams.set('limit', '1');
  if (route.method === 'POST') {
    init.headers['Content-Type'] = 'application/json';
    init.body = JSON.stringify(route.body?.fields.some(f => f.name === 'limit') ? { limit: 1 } : {});
  }
  let status = 0;
  try { status = (await fetch(url, init)).status; } catch { status = -1; }
  results.push({ route: route.id, status });
  await new Promise(r => setTimeout(r, 250));
}
const answered = results.filter(r => r.status >= 200 && r.status < 300);
const denied = results.filter(r => r.status === 401 || r.status === 403);
const failing = results.filter(r => !answered.includes(r) && !denied.includes(r));
for (const r of results) console.log(`${String(r.status).padStart(4)}  ${r.route}`);
console.log(`\n${results.length} read routes checked: ${answered.length} answered, ${denied.length} denied by key permissions, ${failing.length} rejected, missing or failing.`);
process.exit(failing.length ? 1 : 0);
