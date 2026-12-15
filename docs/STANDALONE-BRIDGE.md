# Private standalone Shopmonkey bridge

Source: `CJVlady/shopmonkey-mcp-server`. The bridge is independent of DexDMS and runs as one private Railway service for approved Northwest Motors clients.

## Production contract

- Runtime: Node.js 24.
- Build: `npm ci && npm run build && npm test && npm audit --omit=dev --audit-level=high`.
- Start: `npm run start:http`.
- Liveness: `GET /health`.
- Readiness: `GET /ready`; Railway uses this path.
- MCP endpoint: the public HTTPS origin followed by `/`. It serves MCP 2026-07-28 and 2025-era clients (2025-11-25, 2025-06-18, 2025-03-26) on the same path (v2 SDK, `createMcpHandler` with `legacy: 'stateless'`); claude.ai and ChatGPT connectors negotiate 2025-11-25 today.
- Scale: exactly one replica.
- Restarts: `ON_FAILURE`, up to 10 times (`railway.json`).
- Monitoring: `uptime.yml` probes `/ready` and `/health` every 30 minutes and keeps one `uptime` issue open while either fails (repository variable `MCP_PUBLIC_URL`, defaulting to the current Railway URL); `server_status` reports the last Shopmonkey success and failure without calling it. A 401, or a 403 `API-472811`, means the key must be re-created by an admin signed in as an active admin (see DEPLOYMENT.md, Monitoring and restarts).
- Registry: do not publish the live URL to HAPI or the official MCP Registry.

## Required configuration

Mount one persistent Railway volume at `/data`, then set:

```text
NODE_ENV=production
OAUTH_STATE_PATH=/data/oauth-state.sqlite
MCP_ENABLE_WRITES=true
SHOPMONKEY_COMPANY_ID=<native company id>
SHOPMONKEY_LOCATION_ID=<native location id>
```

`MCP_ENABLE_WRITES=true` is CJ's production decision of 2026-12-14, made in chat ("Сам обнови эти все данные... чтобы все работало как должно быть") after the live acceptance report (LIVE-ACCEPTANCE.md), which states that 195 of the 244 write routes were not executed live. That gap is accepted: those routes are covered by fixture tests only, and the first live use of each one is its acceptance. Set `false` to return to read-only. Operator summary in the DexDMS Manual: page `SHOPMONKEY-MCP-SERVER` (Integrations and AI agents). The two scope IDs are not secrets. Set them before production use: without them `get_api_data` reads every
company, location and account setting the key can see. The server does not refuse to start without them yet.

Also set `EXTERNAL_URL`, `OAUTH_SIGNING_SECRET`, `SHOPMONKEY_API_KEY`, and either `OAUTH_PASSWORD` or `GOOGLE_CLIENT_ID` and `OWNER_EMAILS` (neither is a secret) directly in the approved secret store. Never place their values in GitHub, chat, Drive, Linear, logs or test fixtures. `MCP_AUTH_TOKEN` is optional and must be independent from every other credential.

## OAuth behavior

- OAuth is always required for remote MCP requests.
- Authorization Code with PKCE S256, exact redirect matching and resource audience checks are enforced.
- Owner sign-in is the owner password, or Google sign-in for the accounts in `OWNER_EMAILS` when `GOOGLE_CLIENT_ID` is set (no client secret is used; the password form is then off). The Google ID token is checked against Google's signing keys, issuer, audience, expiry, nonce and verified email, and the owner then approves each client on a consent page that names the host receiving access.
- Authorization codes are single-use. Refresh tokens rotate and cannot be replayed.
- Durable state stores only SHA-256 token hashes, token kind and expiry.
- Valid access tokens and replay denial survive normal restarts while the signing secret and `/data` volume remain intact.
- A missing or unhealthy state database prevents production startup or readiness.

## Safety boundary

The server has 171 tools: 73 legacy, 17 scoped reads, 4 catalog tools that reach every documented route, 72 workflow tools built from the catalog (`SHOPMONKEY_TOOL_PROFILE=compact` hides the 72), 3 help center tools and `server_status`. With `MCP_ENABLE_WRITES=false`, the remote server exposes 65 read-only tools by default, or 82 when both `SHOPMONKEY_COMPANY_ID` and `SHOPMONKEY_LOCATION_ID` are configured with verified scope. Hidden write calls are rejected. With that scope configured, catalog and workflow reads drop rows from another company or location (`scope.withheldRows`) and refuse a single foreign record; writes are not stopped by scope, they report a `scopeWarning` after the fact. With writes enabled, deletions, payments and refunds, payment settings, statements, customer messages, appointments and webhook registrations need `confirm: true` in every tool family (one exception: `record_internal_payment`, which closes only the shop's own invoice; see LIMITATIONS.md); `confirm` is set by the calling model and is not proof of the owner's approval (see LIMITATIONS.md). All 146 read routes answered live (LIVE-ACCEPTANCE.md: 118 passed; the rest hit features that are off in the account, records the account lacks, one provider quirk and one provider timeout). Write routes not executed there are allowed in production by CJ's decision above, so check the result of each first live write against the native record. Mutations never retry automatically after a network failure or a 5xx, whose outcome is uncertain; reconcile the native object first. A 429 is Shopmonkey's rate limiter turning the request away before it runs, so a mutation waits and goes again once (a wait over 10 seconds fails fast with "not run"). After a 429, every request from the server holds until the time Shopmonkey gave, so the limit is not hit again while it lasts. Search tools may use HTTP POST against Shopmonkey search endpoints without mutating provider records; retry safety is decided by the documented route a request matches.

Calls are checked against each tool's schema before they run: an argument the tool does not list (where its schema closes the list) or a missing required one is refused.

Run the read-only live check inside the deployed service with `railway ssh` (the container already has the key, `dist/` and `scripts/`), then `node scripts/live-smoke.mjs`. Not `railway run` or `railway shell`: those copy the key into a process on your own machine. Never copy the key into GitHub to run it.

## Client acceptance

Each client must independently complete OAuth and a real bounded read. A Railway health response, local tests, another client's success or a visible connector does not prove live client acceptance.

ChatGPT and Claude therefore require separate receipts. Do not mark Claude verified from a ChatGPT test.

## Deployment acceptance

1. `/health` and `/ready` return HTTP 200.
2. An unauthenticated MCP POST returns HTTP 401 with protected-resource metadata.
3. OAuth discovery, registration, PKCE authorization and token exchange succeed.
4. Authenticated `tools/list` matches the configuration, and a 2026-07-28 request (per-request `_meta` envelope, no `initialize`) lists the same tools as a 2025-11-25 one: with `MCP_ENABLE_WRITES=true` and both scope IDs, all 171 tools (98 with `SHOPMONKEY_TOOL_PROFILE=compact`); with `false`, read tools only and no `create_order`.
5. A valid access token still works after a controlled restart and a consumed grant remains rejected.
6. Bounded Shopmonkey reads match the intended live account. Acceptance itself performs no write.
7. HAPI searches for the project return no public entry.

## Rollback

Record the exact prior Railway deployment before release. Back up `/data/oauth-state.sqlite` before any future schema change. A rollback to v1 invalidates existing OAuth sessions after restart, so reconnect affected clients. A rollback from 4.x to 3.6.0 only stops 2026-07-28 serving: OAuth state, tokens and 2025-era clients are unaffected. Never delete the volume during an application rollback.
