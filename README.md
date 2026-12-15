> **CJ standalone deployment:** follow [STANDALONE-BRIDGE.md](docs/STANDALONE-BRIDGE.md). It supersedes the older bearer-only deployment instructions below. OAuth variables are required; reads only by default.

# Shopmonkey MCP Server

[![CI](https://github.com/CJVlady/shopmonkey-mcp-server/actions/workflows/ci.yml/badge.svg)](https://github.com/CJVlady/shopmonkey-mcp-server/actions/workflows/ci.yml)

A [Model Context Protocol (MCP)](https://modelcontextprotocol.io) server that wraps the [Shopmonkey REST API (v3)](https://shopmonkey.dev/overview), enabling AI agents and LLMs to interact with shop management data — work orders, customers, vehicles, inventory, appointments, payments, labor, canned services, webhooks, and more.

## Features

- **Every documented Shopmonkey v3 route (390 of 390)** reachable through four catalog tools (`search_api_routes`, `get_api_route`, `get_api_data`, `execute_api_write`); path, query and top-level body fields are checked against the published contract before sending, and a test calls every route through the MCP protocol
- **The web app's own routes too**: a census of the Shopmonkey web app's code (build 8fd85031) found 828 routes it uses that are not published; 7 are curated web-app routes behind named tools, 669 more are reachable through the same catalog tools (344 reads, 325 writes, every write behind `confirm: true`), and the other 153, which no agent should touch (API keys, sign-in, billing, payouts, card readers, credentials, Shopmonkey's staff tools, the customer portal), are refused before anything is sent, as is the published `POST /user/password`
- Deletions, payments, customer messages, appointments, webhook registrations and user or role changes need `confirm: true`, in the catalog, workflow and legacy tools alike (one exception: `record_internal_payment` for the shop's own invoices); with `SHOPMONKEY_COMPANY_ID`/`SHOPMONKEY_LOCATION_ID` set, records from another company or location are withheld
- **72 typed shop workflow tools** (estimate lines, approvals, inspections, time clock, parts, receiving purchase orders, part and core returns, messages) on top of **73 legacy tools** and **17 scoped read tools**, plus the **4 catalog tools** (search, describe, read and write any route), **3 help center tools** that search and read Shopmonkey's official help center (support.shopmonkey.io) live, `server_status` and `get_write_journal` (what agents changed, by whom, and whether Shopmonkey confirmed it) — 171 in all
- **Live-tested on the Northwest Motors account**, latest run 10 on 4.2.0 (Dec 14, 10:11 PM CT): end to end through the deployed server with Google sign-in, in both protocol eras, 28 of 28 read tools, 112 of 146 read routes answered (the rest are features off in the account, records it lacks, one rate-limit refusal and one provider timeout), 62 of 62 write steps on test records (including a purchase order created, received and deleted, and a part return and a core return taken to Refunded and deleted), 20 of 20 confirm gates held, prompts and resources answered, and every test record was removed; the web app's own reads were probed live in run 8 — see [docs/LIVE-ACCEPTANCE.md](docs/LIVE-ACCEPTANCE.md)
- **65 read-only tools** by default (`MCP_ENABLE_WRITES=false`), 82 with `SHOPMONKEY_COMPANY_ID` and `SHOPMONKEY_LOCATION_ID` set; `SHOPMONKEY_TOOL_PROFILE=compact` drops the 72 workflow tools and keeps full coverage. Fixture-tested and live-tested (see docs/LIVE-ACCEPTANCE.md)
- **Guidance for the client model** — `initialize` and `server/discover` return a short operating guide (where to start, when `confirm: true` is allowed, query shapes, the rate limit); every tool has a `title` and precise `readOnlyHint`, `destructiveHint` (the tools behind a confirm gate, and `receive_purchase_order`, which saves a whole PO), `idempotentHint` and `openWorldHint`; **5 prompts** run the shop's routines read-only (`shop_health`, `board_review`, `parts_and_returns`, `order_summary`, `daily_brief`); **3 resources** describe the catalog without calling Shopmonkey (`shopmonkey://catalog/summary`, `shopmonkey://route/{routeId}`, `shopmonkey://never`). See [docs/CAPABILITIES.md](docs/CAPABILITIES.md#what-a-client-sees-besides-the-tools-410)
- **Owner approval of risky writes** — on a client that can show a form (Claude in chat, Claude Code; protocol 2026-07-28), deletions, payments (except `record_internal_payment`) and refunds, customer messages and other gated actions run only after the owner approves the exact action in an Approve / Reject form, once; elsewhere `confirm: true` after the owner's yes still applies. Every write call is journaled (`get_write_journal`)
- **Self-monitoring** — `server_status` reports version, uptime, the last Shopmonkey success and failure (status and error code only) and any 429 cool-down without calling Shopmonkey; GitHub Actions probe `/ready` and `/health` every 30 minutes and watch the Shopmonkey web app for changed `/v3` paths weekly, each keeping one issue open while something is wrong
- **Dual transport** — stdio for local/desktop use, Streamable HTTP for cloud deployment; both speak MCP 2026-07-28 and still serve 2025-era clients (2025-11-25, 2025-06-18, 2025-03-26) on the same entry point, built on the v2 MCP TypeScript SDK (`@modelcontextprotocol/server`)
- Shopmonkey API key authentication (Bearer token to Shopmonkey REST API)
- Automatic retry with exponential backoff on rate limits (429) and server errors (5xx) for reads; a write is retried only after a 429, which Shopmonkey sends before running the request, never after a 5xx or a network failure
- Request concurrency control (max 5 simultaneous API calls)
- 30-second request timeout per call
- Multi-location support via `SHOPMONKEY_LOCATION_ID` or per-request `locationId`
- Descriptive error messages surfacing Shopmonkey error codes and messages
- HTTP transport includes bearer auth, health check endpoint, and graceful shutdown
- Works with Claude Desktop, Cursor, Claude Code, Claude.ai, and any MCP-compatible client

## Quick Start

```bash
git clone https://github.com/CJVlady/shopmonkey-mcp-server.git
cd shopmonkey-mcp-server
npm install
npm run build
```

Copy `.env.example` to `.env` and add your Shopmonkey API key:

```bash
cp .env.example .env
# Edit .env — set SHOPMONKEY_API_KEY to your key
```

Start the server:

```bash
# stdio (local use with Claude Desktop, Cursor, Claude Code)
npm start

# HTTP (cloud deployment, Claude.ai)
npm run start:http
```

## Transports

The server ships two entry points sharing a single tool registry — use whichever matches your deployment target.

### stdio (local use)

```bash
node dist/index.js
# or: npm start
```

Your MCP client spawns this process directly. Used by Claude Desktop, Cursor, and Claude Code. See [MCP Client Configuration](#mcp-client-configuration) below.

### Streamable HTTP (cloud deployment)

```bash
PORT=3000 node dist/http.js
# or: npm run start:http
```

The HTTP server listens on `PORT` (default `3000`) and handles MCP requests at `/`. Required for cloud deployment (Railway, Render) and for connecting to Claude.ai.

One endpoint serves both protocol eras: a request carrying the 2026-07-28 per-request `_meta` envelope is answered as 2026-07-28, anything else as a 2025-era stateless request (`initialize`, then one POST per call). claude.ai and ChatGPT connectors negotiate 2025-11-25 today and see no difference.

**HTTP features:**
- **Authentication** — OAuth is always required. `MCP_AUTH_TOKEN` is an optional separate credential for controlled CLI diagnostics.
- **Durable OAuth** — production stores hashed replay state in `OAUTH_STATE_PATH`; tokens remain valid across normal restarts.
- **Health checks** — `GET /health` is liveness and `GET /ready` verifies durable OAuth state.
- **Graceful shutdown** — Clean exit on SIGTERM/SIGINT with a 5-second timeout.

For cloud deployment instructions, see [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md).

## Tool Reference

### Work Orders (6 tools)

| Tool | Description |
|------|-------------|
| `list_orders` | Filter by number, customer, location, archive state, workflow ID or type (`Estimate`, `RepairOrder`, `Invoice`). Filtered queries check the entire available list. |
| `get_order` | Get full work order details |
| `get_order_file` | The invoice, estimate or inspection PDF of an order as a file, ready to save or attach to a mail |
| `create_order` | Create a new work order |
| `update_order` | Update work order fields |
| `add_service_to_order` | Add a service or canned-service template to an order |

> Orders are soft-deleted, not removed: `execute_api_write` with `"PATCH /order/:id/:action"` and `action: "delete"`. See [docs/LIMITATIONS.md](docs/LIMITATIONS.md).

### Customers (6 tools)

| Tool | Description |
|------|-------------|
| `search_customers` | Search customers by full-body query |
| `search_customers_by_email` | Search for a customer by email address |
| `search_customers_by_phone` | Search for a customer by phone number |
| `get_customer` | Get full customer profile |
| `create_customer` | Create a new customer (name and address fields) |
| `update_customer` | Update customer information |

> Email and phone are sub-resources in Shopmonkey. After creating a customer, use `POST /v3/customer/:id/email` and `/phone_number` to attach contact info. See [docs/LIMITATIONS.md](docs/LIMITATIONS.md).

### Vehicles (7 tools)

| Tool | Description |
|------|-------------|
| `list_vehicles_for_customer` | List all vehicles for a specific customer |
| `lookup_vehicle_by_vin` | Look up a vehicle by VIN number |
| `lookup_vehicle_by_plate` | Check a plate with Shopmonkey's validator (region US, CA, MX or PR); it does not search your vehicles |
| `list_vehicle_owners` | List owners associated with a vehicle |
| `get_vehicle` | Get full vehicle details |
| `create_vehicle` | Add a vehicle (optionally linked to a customer) |
| `update_vehicle` | Update vehicle data |

### Inventory & Parts (4 tools)

| Tool | Description |
|------|-------------|
| `list_inventory_parts` | List parts inventory |
| `get_inventory_part` | Get single part details |
| `list_inventory_tires` | List tire inventory |
| `search_parts` | Search parts catalog by query |

### Appointments (4 tools)

| Tool | Description |
|------|-------------|
| `list_appointments` | List appointments with date and status filters |
| `get_appointment` | Get full appointment details |
| `create_appointment` | Book a new appointment |
| `update_appointment` | Reschedule or update an appointment |

### Payments (4 tools)

| Tool | Description |
|------|-------------|
| `list_payments` | List payments for an order |
| `get_payment` | Get payment details |
| `create_payment` | Record a payment (`amountCents` — integer cents, e.g., $150.50 = `15050`) |
| `record_internal_payment` | Close the shop's own invoice as internal, without the owner form: only its whole balance, only when the customer is the shop itself |

> All money values use integer cents with `*Cents` naming. Never send decimal dollar amounts.

### Technicians & Labor (5 tools)

| Tool | Description |
|------|-------------|
| `list_labor` | List labor line items |
| `list_timeclock` | Technician events overlapping a time window. Use timestamps with offsets. |
| `list_users` | List shop users and technicians |
| `get_user` | Get user/technician profile |
| `assign_technician` | Assign and verify a technician on nested labor lines |

### Services & Canned Services (23 tools)

| Tool | Description |
|------|-------------|
| `list_services` | Read the order collection and page by ordinal and ID |
| `list_canned_services` | List pre-built service templates |
| `get_canned_service` | Get canned service details with line items |
| `create_canned_service` | Create a new canned service template |
| `update_canned_service` | Update a canned service |
| `delete_canned_service` | Delete a canned service template |
| `list_customer_deferred_services` | List deferred (recommended but not yet performed) services |

**Canned service line items** — 5 types (fee, labor, part, subcontract, tire) with add/update/remove operations:

| Fee | Labor | Part | Subcontract | Tire |
|-----|-------|------|-------------|------|
| `add_canned_service_fee` | `add_canned_service_labor` | `add_canned_service_part` | `add_canned_service_subcontract` | `add_canned_service_tire` |
| `update_canned_service_fee` | `update_canned_service_labor` | `update_canned_service_part` | `update_canned_service_subcontract` | `update_canned_service_tire` |
| `remove_canned_service_fee` | `remove_canned_service_labor` | `remove_canned_service_part` | `remove_canned_service_subcontract` | `remove_canned_service_tire` |

### Webhooks (5 tools)

| Tool | Description |
|------|-------------|
| `list_webhooks` | List all registered webhooks |
| `get_webhook` | Get webhook details |
| `create_webhook` | Register a new webhook endpoint with trigger types |
| `update_webhook` | Update a webhook |
| `delete_webhook` | Delete a webhook |

**Supported triggers:** `Appointment`, `Customer`, `Inspection`, `Inventory`, `Message`, `Order`, `Payment`, `PurchaseOrder`, `User`, `Vehicle`, `Vendor`

### Reports — Composite (3 tools)

| Tool | Description |
|------|-------------|
| `report_revenue_summary` | Invoice-date totals with current applied and outstanding amounts. Check `truncated`. |
| `report_appointment_summary` | Appointment counts by confirmation status for a date range |
| `report_open_estimates` | Active unauthorized estimates with age and coverage counts. With an explicit location ID, also returns a compact active board across document types. |

> Composite reports scan at most 1,000 provider records and report when results are truncated.

### Workflow & Locations (2 tools)

| Tool | Description |
|------|-------------|
| `list_workflow_statuses` | Get pipeline/workflow stages |
| `list_locations` | List shop locations |

### Full API coverage (4 tools) and shop workflow tools (72 tools)

| Tool | Description |
|------|-------------|
| `search_api_routes` | Find any of the 390 documented routes by words, resource, method or read/write |
| `get_api_route` | Path, query and body contract of one route |
| `get_api_data` | Call any read route (GET and POST searches) |
| `execute_api_write` | Call any write route; checked before sending, never retried on an uncertain outcome; `confirm: true` for deletions, money and customer messages |

The 72 workflow tools (`add_labor_to_service`, `add_part_to_service`, `create_order_authorization`, `move_order`,
`get_order_pdf`, `create_inspection`, `clock_in`, `clock_out`, `search_inventory_parts`, `search_purchase_orders`,
`receive_purchase_order`, `create_part_return`, `send_message`, `record_refund` and more) are listed with their routes in [docs/CAPABILITIES.md](docs/CAPABILITIES.md#shop-workflow-tools-72-tools).

### Server status (1 tool)

| Tool | Description |
|------|-------------|
| `server_status` | Version, uptime, catalog and tool counts, the time and route of the last successful Shopmonkey call and of the last failure (HTTP status and error code only), an active 429 cool-down and until when, whether writes are enabled, and `keyRefused` when the API key was refused since the last success. Never calls Shopmonkey; listed in read-only mode |

## Prompts and resources

| Prompt | Arguments | Purpose |
|--------|-----------|---------|
| `shop_health` | — | Start-of-session check: connection, board, purchasing, returns, open estimates; red lines first |
| `board_review` | — | Active orders against column SLAs: stuck, untyped, no technician, parts not received, completed not invoiced |
| `parts_and_returns` | — | Purchase orders not received, parts on no repair order, open part and core returns with age and value |
| `order_summary` | `orderId` | One order: services and lines, totals, payments, authorization state, what is missing |
| `daily_brief` | `since` (optional) | What changed since yesterday or a given time |

| Resource | Content |
|----------|---------|
| `shopmonkey://catalog/summary` | Route and tool counts |
| `shopmonkey://route/{routeId}` | One route's contract (URL-encoded id), as `get_api_route` returns it |
| `shopmonkey://never` | The refused routes and why |

The prompts read only; the resources never call Shopmonkey.

## MCP Client Configuration

### Claude Desktop

Add to your `claude_desktop_config.json`:

```json
{
  "mcpServers": {
    "shopmonkey": {
      "command": "node",
      "args": ["dist/index.js"],
      "cwd": "/path/to/shopmonkey-mcp-server",
      "env": {
        "SHOPMONKEY_API_KEY": "your_api_key_here"
      }
    }
  }
}
```

### Cursor

Add to your Cursor MCP settings:

```json
{
  "mcpServers": {
    "shopmonkey": {
      "command": "node",
      "args": ["dist/index.js"],
      "cwd": "/path/to/shopmonkey-mcp-server",
      "env": {
        "SHOPMONKEY_API_KEY": "your_api_key_here"
      }
    }
  }
}
```

### Claude Code

```bash
claude mcp add shopmonkey -e SHOPMONKEY_API_KEY=your_api_key_here -- node /path/to/shopmonkey-mcp-server/dist/index.js
```

### Claude.ai (HTTP transport)

Deploy `dist/http.js` with the required OAuth variables and durable `OAUTH_STATE_PATH`. Connect through the OAuth flow; the Shopmonkey API key stays server-side. See [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md).

## Documentation

| Document | Description |
|----------|-------------|
| [Architecture](docs/architecture.md) | System design, dual transport, tool module pattern, client resilience |
| [Capabilities](docs/CAPABILITIES.md) | Every tool and the route it calls |
| [Changelog](CHANGELOG.md) | Release history |
| [Credits](CREDITS.md) | Fork authors whose field reports drive this project |
| [API Provenance](docs/API-PROVENANCE.md) | Why v1.0.0 called endpoints that do not exist |
| [Limitations](docs/LIMITATIONS.md) | Unsupported operations with rationale and workarounds |
| [Live acceptance](docs/LIVE-ACCEPTANCE.md) | Per-route results of the live run against the Northwest Motors account |
| [Deployment](docs/DEPLOYMENT.md) | Railway + Doppler single-tenant deployment guide |
| [Multi-Tenant Future](docs/MULTI-TENANT-FUTURE.md) | Future-work exploration for multi-shop deployment |

## Environment Variables

| Variable | Required | Default | Description |
|----------|----------|---------|-------------|
| `SHOPMONKEY_API_KEY` | Yes | — | Shopmonkey API key (Settings > Integration > API Keys) |
| `SHOPMONKEY_BASE_URL` | No | `https://api.shopmonkey.cloud/v3` | API base URL |
| `SHOPMONKEY_LOCATION_ID` | No | — | Default location filter for the legacy tools; for the catalog and workflow tools, a check that refuses records from another location (pass location filters in `query`/`body`) |
| `SHOPMONKEY_COMPANY_ID` | No | — | With `SHOPMONKEY_LOCATION_ID`, enables the 17 scoped read tools that reject records from another company or location |
| `SHOPMONKEY_HOUSE_CUSTOMER_ID` | No | — | The shop's own customer record; turns on `record_internal_payment` for its invoices. Unset, that tool refuses every order |
| `SHOPMONKEY_TOOL_PROFILE` | No | `full` | `compact` hides the 72 workflow tools; every route stays reachable through the catalog tools |
| `EXTERNAL_URL` | HTTP: Yes | — | Exact public HTTPS origin used as the OAuth issuer and audience |
| `OAUTH_SIGNING_SECRET` | HTTP: Yes | — | Independent signing secret, at least 32 bytes |
| `OAUTH_PASSWORD` | HTTP, without Google sign-in | — | Owner authorization password, at least 24 characters |
| `OAUTH_STATE_PATH` | Production HTTP: Yes | — | SQLite path on persistent storage; `/data/oauth-state.sqlite` on Railway |
| `MCP_AUTH_TOKEN` | No | — | Optional separate bearer credential for controlled diagnostics |
| `GOOGLE_CLIENT_ID` | No | — | Google sign-in instead of the owner password; not a secret, no client secret is used (see docs/DEPLOYMENT.md) |
| `OWNER_EMAILS` | With Google | — | Google accounts allowed to connect clients, comma-separated |
| `MCP_ENABLE_WRITES` | No | `false` | Set to `true` only after separate write acceptance (NWM production: `true`, CJ's decision of 2026-12-14) |
| `NODE_ENV` | Production HTTP: Yes | — | Must be `production` on Railway |
| `PORT` | No | `3000` | HTTP transport listening port |

The server automatically loads `.env` via [dotenv](https://www.npmjs.com/package/dotenv) if present. You can also pass variables through your shell or MCP client config.

## Development

```bash
npm run build        # Compile TypeScript
npm run dev          # Watch mode (tsc --watch)
npm start            # Start stdio server
npm run start:http   # Start HTTP server
npm test             # Run test suite (requires build first)
npm run catalog:update  # Regenerate src/catalog/routes.generated.ts from shopmonkey.dev
npm run catalog:check   # Exit 1 when the published API differs from the committed catalog
npm run smoke:live      # Read-only live check; run inside the deployed service (railway ssh), never via GitHub
npm run webapp:update   # Regenerate src/catalog/webapp-paths.baseline.txt from app.shopmonkey.cloud
npm run webapp:check    # Exit 1 when the web app's /v3 paths differ from the baseline
```

The test suite covers API mappings, MCP protocol behavior, OAuth security and restart persistence, HTTP hardening, error paths and transport validation.

## Error Handling

The server handles common API scenarios:

- **Missing API key** — Descriptive error with setup instructions
- **Rate limiting (429)** — Automatic retry with exponential backoff (up to 3 attempts), respects `Retry-After` header
- **Server errors (500, 502, 503, 504)** — Automatic retry with backoff
- **Request timeout** — 30-second abort with clear error message
- **Network failures** — Retry with backoff, readable error messages
- **API errors** — Surfaces Shopmonkey error codes (`API-xxxxx`, `ORM-xxxxx`) and human-readable `message` field
- **Refused key (401, 403)** — Says what it means and how to fix it: a 401 means the key is invalid, revoked or expired; a 403 `API-472811` means the key owner's role lost a permission; either way an admin creates a new key while signed in as an active admin, sets `SHOPMONKEY_API_KEY` and restarts. Other 403s name both causes (a feature the account lacks, or a missing role permission). `server_status` shows `keyRefused` until a call succeeds again
- **Wrong arguments** — A call with an argument the tool does not list (where its schema closes the list) or without a required one is refused before anything runs, naming the allowed or required arguments

## API Reference

- [Shopmonkey API Documentation](https://shopmonkey.dev/overview)
- [Shopmonkey API Base URL](https://api.shopmonkey.cloud/v3)
- [Model Context Protocol](https://modelcontextprotocol.io)

## License

[MIT](LICENSE)
