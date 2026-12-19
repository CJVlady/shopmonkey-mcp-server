# Architecture

The Shopmonkey MCP server is a TypeScript application that exposes the [Shopmonkey REST API (v3)](https://shopmonkey.dev/overview) through the [Model Context Protocol](https://modelcontextprotocol.io), enabling AI agents and LLMs to interact with shop management data using structured tool calls.

## Technology Stack

- **TypeScript 7** with strict mode (`types: ["node"]` in tsconfig, since TypeScript 6+ no longer loads `@types/*` on its own)
- **Node.js 24** (ESM with Node16 module resolution and built-in SQLite)
- **MCP TypeScript SDK v2** — [`@modelcontextprotocol/server`](https://www.npmjs.com/package/@modelcontextprotocol/server) (the `Server` class, `createMcpHandler`, `serveStdio`) and [`@modelcontextprotocol/node`](https://www.npmjs.com/package/@modelcontextprotocol/node) (`toNodeHandler`); MCP protocol 2026-07-28 plus the 2025-era revisions (2025-11-25, 2025-06-18, 2025-03-26). `@modelcontextprotocol/client` is used by the tests only
- **dotenv** — environment variable loading
- **node:test** — built-in test runner (no external test framework)

## System Overview

```mermaid
flowchart TB
    subgraph Clients
        CD[Claude Desktop]
        CU[Cursor]
        CC[Claude Code]
        CA[Claude.ai]
    end

    subgraph Entry Points
        STDIO["index.ts<br/>serveStdio(createServer)"]
        HTTP["http.ts<br/>createMcpHandler(createServer) + toNodeHandler<br/>+ Bearer auth + health check"]
    end

    subgraph Core
        SRV["server.ts<br/>createServer()"]
        REG["Tool Registry<br/>172 tools (74 legacy + 17 scoped + 4 catalog + 72 workflow + 3 help center + server_status + get_write_journal), collision-detected, arguments checked; titles and hints from tool-meta.ts"]
        GUIDE["instructions.ts, prompts.ts, resources.ts<br/>operating guide, 5 prompts, 3 catalog resources (no Shopmonkey call)"]
        CLIENT["client.ts<br/>HTTP client + resilience"]
    end

    subgraph Tool Modules ["17 Tool Modules (src/tools/)"]
        APIX["api — catalog tools (every route)"]
        RTE["route-tools — 72 workflow tools"]
        SCP[scoped-api]
        LBL[labels]
        ORD[orders]
        CUST[customers]
        VEH[vehicles]
        INV[inventory]
        APT[appointments]
        PAY[payments]
        LAB[labor]
        SVC[services]
        WF[workflow]
        WH[webhooks]
        RPT[reports]
        HLP[help-center]
        STAT["status — server_status (memory only)"]
    end

    API["Shopmonkey REST API v3<br/>api.shopmonkey.cloud"]

    CD & CU & CC -->|stdio| STDIO
    CA -->|HTTP POST| HTTP

    STDIO --> SRV
    HTTP --> SRV
    SRV --> REG
    SRV --> GUIDE
    REG --> ORD & CUST & VEH & INV & APT & PAY & LAB & SVC & WF & WH & RPT
    ORD & CUST & VEH & INV & APT & PAY & LAB & SVC & WF & WH & RPT --> CLIENT
    CLIENT -->|"Bearer token<br/>REST calls"| API
```

## Dual Transport Architecture

The server supports two transports from a single codebase, sharing one tool registry:

### stdio (local use)

`src/index.ts` — A minimal bootstrap that passes `createServer` to `serveStdio` (`@modelcontextprotocol/server/stdio`). The first message picks the connection's protocol era (an `initialize` for 2025-era clients, `server/discover` or an enveloped request for 2026-07-28) and one server from the factory serves the whole connection. Used by Claude Desktop, Cursor, Claude Code, and other local MCP clients. The MCP client spawns this process directly.

### Streamable HTTP (cloud deployment)

`src/http.ts` — A Node.js HTTP server that hands every authenticated MCP request to one handler, `createMcpHandler(createServer, { legacy: 'stateless' })` wrapped with `toNodeHandler`. The handler builds a fresh server per request and closes it when the exchange ends (a v2 `Server` serves one connection at a time, so none is shared). Designed for Railway, Render, or any cloud host. Includes:

- **Both protocol eras on one endpoint** — a POST whose `params._meta` carries the 2026-07-28 envelope (`io.modelcontextprotocol/protocolVersion`, `io.modelcontextprotocol/clientCapabilities`) with the `MCP-Protocol-Version`, `Mcp-Method` and `Mcp-Name` headers is served as 2026-07-28 (no `initialize`; `server/discover` answers what the server offers). Anything else is served as 2025-era stateless Streamable HTTP, as before: `initialize` negotiates 2025-11-25, 2025-06-18 or 2025-03-26 and each later POST is answered on its own. GET and DELETE answer 405 (there is no session). A malformed 2026-07-28 request gets the SDK's HTTP 400 JSON-RPC error

- **Mandatory OAuth authentication** with PKCE, exact redirect matching and audience binding
- **Durable SQLite replay state** at `OAUTH_STATE_PATH`; only SHA-256 token hashes are stored
- **Optional diagnostic bearer token** via `MCP_AUTH_TOKEN`
- **Liveness** at `GET /health` and **readiness** at `GET /ready`
- **Redacted structured request logs**, security headers and bounded OAuth endpoint rate limits
- **Graceful shutdown** on SIGTERM/SIGINT with a 5-second force-kill timeout; open 2026-07-28 exchanges and streams are closed first

### Shared Server (`createServer()`)

`src/server.ts` is the transport-agnostic core. It:

1. Imports all 17 tool modules
2. Flattens their `definitions` arrays into a master tool list
3. Merges their `handlers` maps with collision detection (logs a warning and overwrites on duplicates)
4. Creates an MCP `Server` instance with the `tools`, `prompts` and `resources` capabilities and the server `instructions` (`src/instructions.ts`), which `initialize` and `server/discover` both return
5. Registers `tools/list` (each definition with its `title` and hints from `src/tool-meta.ts`, computed once at load) and `tools/call`; `CallTool` checks the arguments against the tool's `inputSchema` (missing required argument, or an unlisted one where `additionalProperties` is false) before the handler runs
6. Registers `prompts/list` and `prompts/get` (`src/prompts.ts`: five read-only shop routines; arguments are checked and an unknown prompt is a `-32602` error) and `resources/list`, `resources/templates/list` and `resources/read` (`src/resources.ts`: the catalog summary, one route's contract through the `shopmonkey://route/{routeId}` template, the refused routes; built from the catalog in memory, an unknown URI is `ResourceNotFoundError`, `-32602` on the wire)
7. Returns the server; `createServer` is the factory both entry points call (per HTTP request, per stdio connection), and the same handlers answer both protocol eras

This design means tool registration code exists in exactly one place. Adding a new tool module requires only adding an import and pushing it into the `toolModules` array.

### Tool metadata (`src/tool-meta.ts`)

One module decides what `tools/list` says about each tool beyond its schema, from the facts the server already acts on:
`isRead` (the name rule that also decides what is listed while writes are off), `LEGACY_CONFIRM` and the catalog's
`needsConfirmation` (the confirm gates, which make `destructiveHint`), the route method of each named tool (PUT and
DELETE make `idempotentHint`), and the three tools that answer from memory (`openWorldHint` false). Titles come from the
tool name ("add_labor_to_service" → "Add labor to a service") with a short override table, so a tool added later gets
one without an edit here; a `title` set in a definition wins.

## Tool Module Pattern

Every tool module in `src/tools/` exports two constants:

```typescript
export const definitions: Tool[] = [/* MCP tool definitions */];
export const handlers: ToolHandlerMap = {/* tool name → async handler */};
```

**Handler contract:**
- Signature: `async (args: Record<string, unknown>) => Promise<ToolResponse>`
- Handlers **throw** on errors — the registry's `CallToolRequest` handler catches and wraps them as `{ isError: true }` responses
- Successful responses return `{ content: [{ type: 'text', text: JSON.stringify(data, null, 2) }] }`

**Security patterns:**
- **`pickFields(args, allowedFields)`** — Whitelist body construction. Never spread `args` directly into API request bodies. Preserves falsy values (0, false, empty string).
- **`sanitizePathParam(value)`** — Wraps path parameters in `encodeURIComponent()` before string interpolation to prevent injection.
- **Required-arg validation** — `if (!args.id) return { isError: true, ... }` pattern for required parameters.

## HTTP Client (`client.ts`)

The centralized HTTP client provides resilience for all Shopmonkey API calls:

| Feature | Implementation |
|---------|---------------|
| **Authentication** | Bearer token via `SHOPMONKEY_API_KEY` environment variable |
| **Base URL** | `SHOPMONKEY_BASE_URL` (default: `https://api.shopmonkey.cloud/v3`) |
| **Retry** | Up to 3 attempts on HTTP 429, 500, 502, 503, 504 |
| **Backoff** | Exponential backoff, respects `Retry-After` header |
| **Concurrency** | Max 5 simultaneous requests via semaphore queue |
| **Timeout** | 30-second `AbortController` per request |
| **Rate limiting** | Descriptive error message with retry-after value on 429 exhaustion |
| **Error surfaces** | Shopmonkey error codes (`API-xxxxx`, `ORM-xxxxx`) and `message` field propagated to the LLM |

## Self-monitoring

- `src/status.ts` keeps the last successful and the last failed Shopmonkey call: time, documented route template and
  read/write class, plus HTTP status and error code for the failure. `client.ts` records every call; nothing from a
  request or answer body, no record ID and no key is kept.
- `server_status` (`src/tools/status.ts`) returns that, the 429 cool-down from `client.ts`, version, uptime, catalog
  and tool counts and the write switch. It never calls Shopmonkey.
- A 401 or 403 from Shopmonkey becomes an error that names the cause and the fix (`authFailureMessage` in
  `client.ts`); a 403 `API-472811` means the key owner's role lost a permission.
- Outside the process: `uptime.yml` (every 30 minutes, `/ready` and `/health`), `api-drift.yml` (weekly,
  shopmonkey.dev against the catalog), `webapp-drift.yml` (weekly, the web app's `/v3` paths against
  `src/catalog/webapp-paths.baseline.txt`) and Dependabot (weekly npm and Actions updates). Railway restarts the
  service on a crash (`ON_FAILURE`, 10 tries).

## Error Propagation

```
Tool handler throws → server.ts CallTool catch → { isError: true, text: "Error: ..." } → MCP client
```

The error flow is intentionally simple:
1. `client.ts` parses the Shopmonkey API response and throws an `Error` with the API's `code` and `message` fields
2. Tool handlers do **not** catch — they let errors propagate
3. `server.ts` catches in the `CallToolRequest` handler and wraps as an MCP error response
4. The MCP client (Claude, Cursor, etc.) receives a structured error it can reason about

## Testing Architecture

- **9 test files** covering mock-API, protocol, error paths, and transport
- Tests run against compiled JavaScript: `npm run build && npm test` (`node --test dist/tests/*.test.js`)
- Mock API tests use `globalThis.fetch` monkey-patching — no HTTP server needed
- Protocol test (`mcp-protocol.test.ts`) spawns the actual built binary and drives it with an SDK client over stdio, once with the 2025 handshake and once pinned to 2026-07-28
- HTTP transport test (`http-transport.test.ts`) spawns `dist/http.js` on an OS-assigned port: a pinned 2026-07-28 SDK client, raw 2025-11-25 / 2025-06-18 / 2025-03-26 initialize plus `tools/call`, identical `tools/list` and `tools/call` answers in both eras, the same instructions (`initialize` and `server/discover`), prompts and resources in both eras, and malformed 2026-07-28 requests
- `mcp-ux.test.ts` drives an in-memory SDK client: the instructions name only real tools, every tool has a title and all four hints, `destructiveHint` equals the confirm gate for every write tool (plus `WHOLE_RECORD_SAVES`), prompts list and build (with and without arguments, refusals), resources list, read and refuse unknown URIs without calling Shopmonkey

## Directory Structure

```
shopmonkey-mcp-server/
├── src/
│   ├── index.ts              # stdio entry point
│   ├── http.ts               # HTTP entry point (auth, health, shutdown)
│   ├── server.ts             # Shared server factory (createServer)
│   ├── client.ts             # Shopmonkey API HTTP client
│   ├── status.ts             # Last Shopmonkey success and failure, for server_status
│   ├── tool-meta.ts          # Tool titles and hints, LEGACY_CONFIRM, the read rule
│   ├── instructions.ts       # The operating guide returned by initialize and server/discover
│   ├── prompts.ts            # 5 read-only shop routines (prompts/list, prompts/get)
│   ├── resources.ts          # Catalog summary, route contract template, refused routes
│   ├── catalog/
│   │   ├── routes.generated.ts  # 390 documented routes (generated from shopmonkey.dev)
│   │   ├── webapp-routes.ts  # 7 routes read from the web app's code, curated (4 live-tested)
│   │   ├── webapp-census.generated.ts  # 669 more app routes and 153 refused ones (scripts/generate-webapp-census.mjs)
│   │   ├── webapp-paths.baseline.txt  # /v3 paths in the web app's code (scripts/webapp-drift.mjs)
│   │   ├── index.ts          # Route lookup, access class, request validation, confirmation rules
│   │   └── types.ts
│   ├── types/
│   │   ├── shopmonkey.ts     # API response types + entity interfaces
│   │   └── tools.ts          # Tool handler types + pickFields utility
│   ├── tools/
│   │   ├── orders.ts         # 4 tools
│   │   ├── customers.ts      # 6 tools
│   │   ├── vehicles.ts       # 7 tools
│   │   ├── inventory.ts      # 4 tools
│   │   ├── appointments.ts   # 4 tools
│   │   ├── payments.ts       # 3 tools
│   │   ├── labor.ts          # 4 tools
│   │   ├── services.ts       # 23 tools (line-item schemas from the catalog)
│   │   ├── workflow.ts       # 2 tools
│   │   ├── webhooks.ts       # 5 tools
│   │   ├── reports.ts        # 3 tools
│   │   ├── labels.ts         # 3 tools
│   │   ├── scoped-api.ts     # 17 scoped read tools
│   │   ├── api.ts            # 4 catalog tools: every documented route
│   │   ├── route-tools.ts    # 72 workflow tools built from the catalog
│   │   ├── help-center.ts    # 3 help center tools
│   │   └── status.ts         # server_status
│   └── tests/
│       ├── api-coverage.test.ts  # every catalog route through MCP
│       ├── mock-api.test.ts
│       ├── tools.test.ts
│       ├── error-paths.test.ts
│       ├── mcp-protocol.test.ts
│       ├── canned-service.test.ts
│       ├── webhook.test.ts
│       ├── reports.test.ts
│       ├── http-transport.test.ts
│       ├── mcp-ux.test.ts    # instructions, titles and hints, prompts, resources
│       └── client.test.ts
├── docs/                     # Client & community documentation
├── dist/                     # Compiled JavaScript (gitignored)
├── scripts/                  # generate-api-catalog.mjs, generate-webapp-census.mjs, webapp-census/, webapp-drift.mjs, live-smoke.mjs
├── .github/workflows/ci.yml  # Build + test on push/PR
├── .github/workflows/api-drift.yml  # Weekly check against shopmonkey.dev
├── .github/workflows/webapp-drift.yml  # Weekly check of the web app's /v3 paths
├── .github/workflows/uptime.yml  # /ready and /health every 30 minutes
├── .github/dependabot.yml    # Weekly npm and Actions updates
├── package.json
├── tsconfig.json
└── README.md
```
