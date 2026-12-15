// Serves the built MCP server on 127.0.0.1 for the MCP conformance suite (npm run conformance), behind the same
// DNS-rebinding guard as production (dist/origin.js). No auth here: the suite cannot send a token. The scenarios only
// use the MCP layer and make no Shopmonkey call, so a placeholder key is enough.
import { createServer as createHttpServer } from 'node:http';
import { createMcpHandler } from '@modelcontextprotocol/server';
import { toNodeHandler } from '@modelcontextprotocol/node';

// Always the placeholder: this server has no auth, so it must never hold a real key.
process.env.SHOPMONKEY_API_KEY = 'conformance-placeholder';
delete process.env.MCP_ENABLE_WRITES;
const { createServer } = await import('../dist/server.js');
const { originPolicy, originRefusal } = await import('../dist/origin.js');

const port = Number(process.env.PORT ?? 3999);
const policy = originPolicy({});
const serve = toNodeHandler(createMcpHandler(() => createServer(), { legacy: 'stateless' }));
const http = createHttpServer((req, res) => {
  if (req.url !== '/mcp' && !req.url?.startsWith('/mcp?')) {
    res.statusCode = 404;
    return void res.end();
  }
  const refusal = originRefusal(req.headers.host, req.headers.origin, policy);
  if (refusal) {
    res.writeHead(403, { 'Content-Type': 'application/json' });
    return void res.end(JSON.stringify({ error: 'forbidden', error_description: refusal }));
  }
  serve(req, res);
});
http.listen(port, '127.0.0.1', () => process.stdout.write(`conformance server on http://127.0.0.1:${port}/mcp\n`));
