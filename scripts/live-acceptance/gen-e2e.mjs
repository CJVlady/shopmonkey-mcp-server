// End-to-end acceptance through the deployed MCP server: OAuth sign-in, tools/list, every read tool that needs
// no arguments, every documented read route and the write chain on test records, all as MCP tool calls.
// Uses the read and write plans of gen-reads.mjs and gen-writes.mjs, without the payment steps (money stays
// with the owner). A route with a named workflow tool is called through that tool, the rest through
// get_api_data / execute_api_write. Steps that need confirm are first sent without it and must be refused.
//
//   npm run build && node scripts/live-acceptance/gen-reads.mjs && node scripts/live-acceptance/gen-writes.mjs
//   node scripts/live-acceptance/gen-e2e.mjs
import { readFileSync, writeFileSync } from 'node:fs';
const { findRoute, needsConfirmation, routeAccess } = await import('../../dist/catalog/index.js');
const { NAMED_ROUTES } = await import('../../dist/tools/route-tools.js');

const here = (name) => new URL(`./${name}`, import.meta.url);
const reads = JSON.parse(readFileSync(here('reads.json'), 'utf8'));
const writes = JSON.parse(readFileSync(here('writes.json'), 'utf8'));
const named = Object.fromEntries(NAMED_ROUTES.map(([name, routeId]) => [routeId, name]));

const fill = (v) => typeof v === 'string' ? v.replace(/\{\{[^}]+\}\}/g, 'x')
  : Array.isArray(v) ? v.map(fill) : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, fill(x)])) : v;

const readPlan = reads.map((r) => ({ ...r, tool: named[r.id] ?? 'get_api_data' }));
const writePlan = writes
  .filter((s) => !s.key.startsWith('payment.'))
  .map((s) => {
    const route = findRoute({ routeId: s.routeId });
    const generic = routeAccess(route) === 'read' ? 'get_api_data' : 'execute_api_write';
    // A tool step (receive_purchase_order, create_part_return) keeps its tool; its gate follows the route it writes.
    return { ...s, tool: s.tool ?? named[s.routeId] ?? generic, generic, confirm: needsConfirmation(route, fill(s.path), fill(s.body)) };
  });

const source = readFileSync(here('reads-runner.template.js'), 'utf8');
const start = source.indexOf('  function fillPool() {');
const end = source.indexOf('  async function runAll');
if (start < 0 || end < start) throw new Error('fillPool not found in reads-runner.template.js');

const runner = readFileSync(here('e2e-runner.template.js'), 'utf8')
  .replace('__READS__', JSON.stringify(readPlan))
  .replace('__WRITES__', JSON.stringify(writePlan))
  .replace('  /*__FILL_POOL__*/\n', source.slice(start, end));
if (/__READS__|__WRITES__|__FILL_POOL__/.test(runner)) throw new Error('a placeholder in e2e-runner.template.js was not replaced');
writeFileSync(here('runner-e2e.js'), runner);
console.log('e2e reads', readPlan.length, '(named tools', readPlan.filter((r) => r.tool !== 'get_api_data').length + ')',
  'writes', writePlan.length, '(named tools', writePlan.filter((s) => s.tool !== s.generic).length + ',', 'purchasing', writePlan.filter((s) => s.e2eOnly).length + ',',
  'confirm-gated', writePlan.filter((s) => s.confirm).length + ')');
