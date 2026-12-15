#!/usr/bin/env node

import 'dotenv/config';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { createServer } from './server.js';

// The first message picks the protocol era for the connection: an `initialize` pins a 2025-era server, a 2026-07-28
// request (or `server/discover`) a modern one. Either way one server from the same factory serves the whole connection.
try {
  serveStdio(() => createServer(), {
    onerror: (error) => console.error('MCP error:', error.message),
  });
} catch (error) {
  console.error('Fatal:', error instanceof Error ? error.message : String(error));
  process.exit(1);
}
