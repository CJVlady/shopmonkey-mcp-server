// npm run conformance (after npm run build): starts scripts/conformance-server.mjs, runs the official MCP conformance
// suite against it with conformance-baseline.yml, and exits with the suite's code. Five minutes at most.
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const SUITE = '@modelcontextprotocol/conformance@0.1.16';
const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const port = process.env.CONFORMANCE_PORT ?? '3999';

// The unauthenticated test server never sees a real key or the write switch, whatever the shell exports.
const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(SHOPMONKEY_|MCP_|OAUTH_|GOOGLE_|SENTRY_|JOURNAL_)/.test(k)));
const server = spawn(process.execPath, [join(root, 'scripts/conformance-server.mjs')], {
  env: { ...env, PORT: port },
  stdio: ['ignore', 'pipe', 'inherit'],
});
let suite;
const stop = (code, message) => {
  if (message) process.stderr.write(`${message}\n`);
  suite?.kill();
  server.kill();
  process.exit(code);
};
setTimeout(() => stop(1, 'conformance: gave up after 5 minutes'), 5 * 60_000).unref();

await new Promise((resolve, reject) => {
  server.stdout.on('data', d => { if (String(d).includes('conformance server on')) resolve(); });
  server.once('error', reject);
  server.once('exit', code => reject(new Error(`conformance server exited (${code})`)));
}).catch(error => stop(1, `conformance: ${error.message}`));

suite = spawn('npx', ['-y', SUITE, 'server', '--url', `http://127.0.0.1:${port}/mcp`, '--suite', 'all',
  '--expected-failures', join(root, 'conformance-baseline.yml')], { env, stdio: 'inherit' });
suite.once('error', error => stop(1, `conformance: ${error.message}`));
suite.once('exit', code => stop(code ?? 1));
