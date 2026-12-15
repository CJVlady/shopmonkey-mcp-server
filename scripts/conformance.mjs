// npm run conformance: builds nothing; run `npm run build` first. Starts scripts/conformance-server.mjs, runs the
// official MCP conformance suite against it with conformance-baseline.yml, and exits with the suite's code.
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const SUITE = '@modelcontextprotocol/conformance@0.1.16';
const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const port = process.env.CONFORMANCE_PORT ?? '3999';

const server = spawn(process.execPath, [join(root, 'scripts/conformance-server.mjs')], {
  env: { ...process.env, PORT: port },
  stdio: ['ignore', 'pipe', 'inherit'],
});
await new Promise((resolve, reject) => {
  server.stdout.on('data', d => { if (String(d).includes('conformance server on')) resolve(); });
  server.once('exit', code => reject(new Error(`conformance server exited (${code})`)));
});

const suite = spawn('npx', ['-y', SUITE, 'server', '--url', `http://127.0.0.1:${port}/mcp`, '--suite', 'all',
  '--expected-failures', join(root, 'conformance-baseline.yml')], { stdio: 'inherit' });
const code = await new Promise(resolve => suite.once('exit', resolve));
server.kill();
process.exit(code ?? 1);
