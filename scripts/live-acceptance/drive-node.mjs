// Runs the browser e2e runner in Node against the deployed server, so no browser tab has to stay open.
// The owner signs in in Chrome; the landing address (/health?code=...) is dropped into href.txt and handed to the
// runner over its BroadcastChannel. The code only works with the PKCE verifier that lives inside this process.
// Results (never the token) go to result.json.
//
//   npm run build && node scripts/live-acceptance/gen-reads.mjs && node scripts/live-acceptance/gen-writes.mjs
//   node scripts/live-acceptance/gen-e2e.mjs
//   GAP_MS=1200 node scripts/live-acceptance/drive-node.mjs <folder with a-reads.js, b-writes.js, c-runner.js>
// (split runner-e2e.js into the three files with the READS and WRITES arrays as window.__E2E_READS / __E2E_WRITES).
// Open authurl.txt in the owner's browser, sign in, allow, and write the landing address into href.txt.
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import vm from 'node:vm';

const dir = process.env.E2E_DIR ? process.env.E2E_DIR.replace(/\/?$/, '/') : process.cwd() + '/';
const inject = process.argv[2];
const origin = 'https://shopmonkey-mcp-production-d051.up.railway.app';
const realFetch = globalThis.fetch;
// Shopmonkey's rate limit is not published; pace MCP calls so the run stays under it.
const gapMs = Number(process.env.GAP_MS ?? 0);
let next = 0;
globalThis.fetch = async (url, opts) => {
  if (gapMs && String(url) === '/') { const now = Date.now(); const wait = Math.max(0, next - now); next = Math.max(now, next) + gapMs; if (wait) await new Promise((r) => setTimeout(r, wait)); }
  return realFetch(new URL(String(url), origin), opts);
};
globalThis.location = { origin };
globalThis.window = globalThis;
const el = () => ({ style: {}, set textContent(_) {}, onclick: null });
globalThis.document = { createElement: el, body: { appendChild() {} } };

for (const f of ['a-reads.js', 'b-writes.js', 'c-runner.js']) {
  let code = readFileSync(inject + f, 'utf8');
  if (f === 'c-runner.js' && process.env.SKIP_SWEEP) code = code.replace('const queue = [...sweep];', 'const queue = [];');
  const out = vm.runInThisContext(code, { filename: f });
  console.log(f, '->', out);
}
const E = globalThis.__e2e;
for (let i = 0; i < 50 && !E.authUrl; i++) await new Promise((r) => setTimeout(r, 200));
writeFileSync(dir + 'authurl.txt', E.authUrl ?? 'none: ' + E.phase + ' ' + (E.error ?? ''));
console.log('authUrl written');

const channel = new BroadcastChannel('nwm-e2e-sign-in');
const started = Date.now();
while (!existsSync(dir + 'href.txt')) {
  if (Date.now() - started > 15 * 60_000) { console.log('no sign-in within 15 minutes'); process.exit(2); }
  await new Promise((r) => setTimeout(r, 300));
}
channel.postMessage(readFileSync(dir + 'href.txt', 'utf8').trim());
channel.close();
console.log('code handed over');

const save = () => {
  const { authUrl, ...rest } = E;
  writeFileSync(dir + 'result.json', JSON.stringify({ ...rest, gapMs }, null, 1));
};
const tick = setInterval(save, 5000);
while (!E.done && E.phase !== 'failed') await new Promise((r) => setTimeout(r, 1000));
clearInterval(tick);
save();
E.finished = new Date().toISOString();
save();
console.log('finished:', E.phase, E.error ?? '', E.fatal ?? '', 'GAP_MS=' + gapMs);
process.exit(0);
