#!/usr/bin/env node
// Builds src/catalog/routes.generated.ts from the published Shopmonkey API
// reference (https://shopmonkey.dev/resources/*). Every documented route —
// method, path, URL/query parameters and top-level body fields — becomes one
// catalog entry, so the MCP can reach all of them and tests can prove it.
//
//   node scripts/generate-api-catalog.mjs            # fetch live docs, write catalog
//   node scripts/generate-api-catalog.mjs --check    # fetch live docs, exit 1 on drift
//   node scripts/generate-api-catalog.mjs --from-dir <dir>   # parse saved <resource>.html files
import { readFile, writeFile, readdir } from 'node:fs/promises';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const OUT = join(ROOT, 'src', 'catalog', 'routes.generated.ts');
const DOCS = 'https://shopmonkey.dev';
const args = process.argv.slice(2);
const check = args.includes('--check');
const fromDir = args.includes('--from-dir') ? args[args.indexOf('--from-dir') + 1] : undefined;

const decode = (s) => s
  .replace(/<!-- -->/g, '')
  .replace(/<[^>]+>/g, '')
  .replace(/&#x27;/g, "'").replace(/&quot;/g, '"').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
  .replace(/&amp;/g, '&').replace(/&nbsp;/g, ' ')
  .replace(/\s+/g, ' ').trim();

async function loadPages() {
  if (fromDir) {
    const files = (await readdir(fromDir)).filter(f => /^[a-z_]+\.html$/.test(f));
    return Promise.all(files.map(async f => ({ resource: f.replace(/\.html$/, ''), html: await readFile(join(fromDir, f), 'utf8') })));
  }
  const sitemap = await (await fetch(`${DOCS}/sitemap.xml`)).text();
  const resources = [...sitemap.matchAll(/<loc>https:\/\/shopmonkey\.dev\/resources\/([a-z_]+)<\/loc>/g)].map(m => m[1]);
  if (resources.length < 40) throw new Error(`sitemap listed only ${resources.length} resource pages`);
  const pages = [];
  for (const resource of resources) {
    const res = await fetch(`${DOCS}/resources/${resource}`);
    if (!res.ok) throw new Error(`GET /resources/${resource} -> HTTP ${res.status}`);
    pages.push({ resource, html: await res.text() });
  }
  return pages;
}

function parseType(raw) {
  const text = decode(raw);
  const required = /\bRequired\b/.test(text);
  const deprecated = /\bDeprecated\b/.test(text);
  const type = text.replace(/\b(Required|Deprecated)\b/g, '').trim();
  const flags = deprecated ? { required, deprecated } : { required };
  const oneOf = /^one of:\s*(.+)$/i.exec(type);
  if (oneOf) {
    const values = oneOf[1].split(/\s*,\s*/).map(v => v.replace(/^'(.*)'$/, '$1').trim()).filter(Boolean);
    // The docs render a schema union (string | object, ...) as "one of: any, any": no usable enum.
    if (values.includes('any')) return { type: 'any', ...flags };
    const numeric = values.every(v => /^-?\d+(\.\d+)?$/.test(v));
    return { type: numeric ? 'number' : 'string', enum: numeric ? values.map(Number) : values, ...flags };
  }
  return { type: type || 'any', ...flags };
}

function parseFields(chunk) {
  const fields = [];
  for (const li of chunk.matchAll(/<dl[^>]*>([\s\S]*?)<\/dl>/g)) {
    const dl = li[1];
    const name = /<dt[^>]*>Name<\/dt><dd[^>]*>([\s\S]*?)<\/dd>/.exec(dl);
    const type = /<dt[^>]*>Type<\/dt><dd[^>]*>([\s\S]*?)<\/dd>/.exec(dl);
    const desc = /<dt[^>]*>Description<\/dt><dd[^>]*>([\s\S]*?)<\/dd>/.exec(dl);
    if (!name || !type) continue;
    const t = parseType(type[1]);
    const field = { name: decode(name[1]), type: t.type, required: t.required };
    if (t.enum) field.enum = t.enum;
    if (t.deprecated) field.deprecated = true;
    const d = desc ? decode(desc[1]) : '';
    if (d) field.description = d;
    fields.push(field);
  }
  return fields;
}

function parseRequest(section) {
  const request = section.split(/<h3[^>]*>Produces<\/h3>/)[0];
  const heads = [...request.matchAll(/<h3[^>]*>([\s\S]*?)<\/h3>/g)];
  const out = { pathParams: [], query: [], body: null };
  for (let i = 0; i < heads.length; i++) {
    const label = decode(heads[i][1]);
    const chunk = request.slice(heads[i].index + heads[i][0].length, i + 1 < heads.length ? heads[i + 1].index : undefined);
    if (label === 'URL parameters') out.pathParams = parseFields(chunk);
    else if (label === 'Query String parameters') out.query = parseFields(chunk);
    else if (label === 'Consumes') out.body = { fields: parseFields(chunk), nested: {} };
    else if (/^Properties for /.test(label) && out.body) {
      const owner = /<code[^>]*>([\s\S]*?)<\/code>/.exec(heads[i][1]);
      const key = owner ? decode(owner[1]) : label.replace(/^Properties for /, '');
      if (!out.body.nested[key]) out.body.nested[key] = parseFields(chunk);
    }
  }
  if (out.body && Object.keys(out.body.nested).length === 0) delete out.body.nested;
  return out;
}

function parsePage({ resource, html }) {
  const header = /<span class="font-mono text-xs text-gray-500">(\/v3\/[^<]+)<\/span><\/div><h2 id="([^"]+)"[^>]*>(?:<a[^>]*>)?([\s\S]*?)(?:<\/a>)?<\/h2>/g;
  const hits = [...html.matchAll(header)];
  const routes = [];
  for (let i = 0; i < hits.length; i++) {
    const h = hits[i];
    const before = html.slice(Math.max(0, h.index - 800), h.index);
    const methods = [...before.matchAll(/>(GET|POST|PUT|PATCH|DELETE)<\/span>/g)];
    if (!methods.length) throw new Error(`no method for ${h[1]} on ${resource}`);
    const method = methods[methods.length - 1][1];
    const section = html.slice(h.index + h[0].length, i + 1 < hits.length ? hits[i + 1].index : undefined);
    const p = /<p[^>]*>([\s\S]*?)<\/p>/.exec(section);
    const req = parseRequest(section);
    const route = {
      method,
      path: h[1].replace(/^\/v3/, ''),
      resource,
      title: decode(h[3]),
      anchor: h[2],
    };
    const description = p ? decode(p[1]) : '';
    if (description && !/^The following content type/.test(description)) route.description = description;
    route.pathParams = req.pathParams;
    route.query = req.query;
    if (req.body) route.body = req.body;
    routes.push(route);
  }
  return routes;
}

const pages = await loadPages();
const byKey = new Map();
for (const page of pages.sort((a, b) => a.resource.localeCompare(b.resource))) {
  for (const route of parsePage(page)) {
    const key = `${route.method} ${route.path}`;
    const seen = byKey.get(key);
    // A route shown on several pages belongs to the page named after its first path segment.
    if (!seen || (seen.resource !== route.path.split('/')[1] && route.resource === route.path.split('/')[1])) byKey.set(key, route);
  }
}
const routes = [...byKey.values()].sort((a, b) => a.path.localeCompare(b.path) || a.method.localeCompare(b.method));
for (const r of routes) {
  // The id is the route itself, so it never shifts when the docs reorder their pages.
  r.id = `${r.method} ${r.path}`;
  delete r.anchor;
}
if (routes.length < 300) throw new Error(`parsed only ${routes.length} routes; the docs markup probably changed`);

const ordered = routes.map(({ id, method, path, resource, title, description, pathParams, query, body }) =>
  Object.fromEntries(Object.entries({ id, method, path, resource, title, description, pathParams, query, body }).filter(([, v]) => v !== undefined)));
const text = `// GENERATED by scripts/generate-api-catalog.mjs from ${DOCS}/resources — do not edit by hand.
// Regenerate with \`npm run catalog:update\`; CI fails when the published API drifts from this file.
import type { RouteSpec } from './types.js';

export const ROUTES: RouteSpec[] = ${JSON.stringify(ordered, null, 1)};
`;

if (check) {
  const current = await readFile(OUT, 'utf8').catch(() => '');
  if (current !== text) {
    const old = new Set([...current.matchAll(/"method": "([A-Z]+)",\n\s*"path": "([^"]+)"/g)].map(m => `${m[1]} ${m[2]}`));
    const now = new Set(routes.map(r => `${r.method} ${r.path}`));
    const added = [...now].filter(k => !old.has(k));
    const removed = [...old].filter(k => !now.has(k));
    console.error(`Shopmonkey API docs drifted from the committed catalog (${routes.length} routes now).`);
    if (added.length) console.error('Added:\n  ' + added.join('\n  '));
    if (removed.length) console.error('Removed:\n  ' + removed.join('\n  '));
    if (!added.length && !removed.length) console.error('Route list is the same; parameters or descriptions changed.');
    process.exit(1);
  }
  console.log(`Catalog current: ${routes.length} routes.`);
} else {
  await writeFile(OUT, text);
  console.log(`Wrote ${routes.length} routes to ${OUT}`);
}
