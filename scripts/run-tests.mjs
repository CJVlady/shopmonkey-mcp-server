#!/usr/bin/env node
// Runs the test suite without the deployment's own configuration.
// Railway exposes service variables at build time and the build runs `npm test`,
// so without this the suite would see the production key, scope IDs and write
// switch: tool counts and scoped fixtures change, and the build fails.
import { spawnSync } from 'node:child_process';
import { readdirSync } from 'node:fs';

const DEPLOYMENT_VAR = /^(SHOPMONKEY_|OAUTH_|MCP_|GOOGLE_|SENTRY_|RAILWAY_)/;
const EXTRA = ['EXTERNAL_URL', 'NODE_ENV', 'PORT', 'ACCESS_TOKEN_TTL', 'REFRESH_TOKEN_TTL', 'OWNER_EMAILS'];

const env = { ...process.env };
for (const name of Object.keys(env)) {
  if (DEPLOYMENT_VAR.test(name) || EXTRA.includes(name)) delete env[name];
}

const files = readdirSync('dist/tests')
  .filter((file) => file.endsWith('.test.js'))
  .sort()
  .map((file) => `dist/tests/${file}`);

const result = spawnSync(process.execPath, ['--test', ...files], { stdio: 'inherit', env });
process.exit(result.status ?? 1);
