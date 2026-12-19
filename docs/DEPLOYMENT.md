# Private Railway deployment

This deployment is single-tenant and private. It is not a public hosted Shopmonkey service.

## Prerequisites

- Node.js 24 for local verification.
- The existing Railway project and GitHub repository.
- A Shopmonkey API key entered only in Railway Variables or an approved secret manager.
- One persistent Railway volume.

## Build and start

`railway.json` is authoritative:

- Build: `npm ci && npm run build && npm test`. Railway exposes the service variables during the build; `npm test` (scripts/run-tests.mjs) removes every `SHOPMONKEY_*`, `OAUTH_*`, `MCP_*` and `GOOGLE_*` variable plus `OWNER_EMAILS`, `EXTERNAL_URL`, `NODE_ENV`, `PORT`, `ACCESS_TOKEN_TTL` and `REFRESH_TOKEN_TTL` before the suite runs, so the test suite never sees the production key, scope or write switch. `npm ci` and `npm run build` still run with them set. CI runs the suite a second time with those variables set to placeholders.
- Start: `npm run start:http`
- Readiness check: `/ready`
- Restart policy: on failure, at most three retries

CI additionally runs a production dependency audit and package dry run.

## Persistent OAuth state

Create one volume and mount it at `/data`. Do this before deploying v2. Set:

```text
NODE_ENV=production
OAUTH_STATE_PATH=/data/oauth-state.sqlite
```

The database contains only SHA-256 hashes of consumed authorization codes and refresh tokens, their kind and expiry. Keep one service replica; SQLite is not the shared state layer for a multi-replica deployment.

## Required variables

| Variable | Requirement |
|---|---|
| `SHOPMONKEY_API_KEY` | Required; secret |
| `EXTERNAL_URL` | Required; exact public HTTPS origin, no trailing slash |
| `OAUTH_SIGNING_SECRET` | Required; independent secret of at least 32 bytes |
| `OAUTH_PASSWORD` | Owner password of at least 24 characters; required only without Google sign-in |
| `GOOGLE_CLIENT_ID` | Google sign-in (OAuth client of type Web application). Not a secret: Google posts the ID token back, so no client secret is used |
| `OWNER_EMAILS` | With Google sign-in: comma-separated Google accounts allowed to connect clients, e.g. `cj@nw-motors.com` |
| `OAUTH_STATE_PATH` | Required; `/data/oauth-state.sqlite` |
| `NODE_ENV` | Required; `production` |
| `MCP_ENABLE_WRITES` | Required; production value `true` by CJ's decision of 2026-12-14 (see STANDALONE-BRIDGE.md, Required configuration) |
| `SHOPMONKEY_COMPANY_ID` | Required for production; with the location ID, scopes every catalog read |
| `SHOPMONKEY_LOCATION_ID` | Required for production; default location for legacy tools and scope check for catalog tools |
| `SHOPMONKEY_HOUSE_CUSTOMER_ID` | Optional; the ID of the shop's own customer record. Turns on `record_internal_payment` for that customer's invoices; unset, the tool refuses every order |
| `MCP_AUTH_TOKEN` | Optional independent CLI/diagnostic credential |
| `JOURNAL_PATH` | Optional; the write journal's SQLite file. Default: `write-journal.sqlite` beside `OAUTH_STATE_PATH` (on the volume); in memory when neither is set |
| `SENTRY_DSN` | Optional; turns on error reporting to Sentry (project `shopmonkey-mcp` in the `dexdmscom` organization). A DSN is not a secret but stays in Railway Variables |
| `SENTRY_ENVIRONMENT` | Optional; defaults to `production` |
| `MCP_ALLOWED_HOSTS` | Optional; extra host names the MCP endpoint answers, comma-separated. `EXTERNAL_URL`'s host and loopback are always allowed |
| `MCP_ALLOWED_ORIGINS` | Optional; extra browser origins, comma-separated. `EXTERNAL_URL`, `https://claude.ai`, `https://chatgpt.com` and `https://chat.openai.com` are always allowed |

Do not print secret values while verifying configuration.

## Google sign-in

Instead of the owner password, clients can sign in with an allowed Google account. In Google Cloud, create an OAuth
client of type Web application with the authorized redirect URI `<EXTERNAL_URL>/oauth/google/callback`; for a
Google Workspace account use an Internal consent screen. Google posts the signed ID token straight back
(`response_type=id_token`, `response_mode=form_post`), so the client secret is never used and never stored.

**Hard rule for the Google client.** Because the ID token itself is the proof, the OAuth client behind
`GOOGLE_CLIENT_ID` must belong to this server alone: exactly one authorized redirect URI,
`<EXTERNAL_URL>/oauth/google/callback`, no authorized JavaScript origins, and no other app (DexDMS included) using
it. Any second redirect URI or origin would let someone collect an owner ID token there and replay it here.
Put the client ID in the Railway variables with
`OWNER_EMAILS`, then redeploy. Connecting a client then goes through Google instead of the password form, followed
by one consent page that names the client and the host that receives access (a host other than Claude or ChatGPT
gets a warning). Each client still needs its own live connection and bounded read before it counts as accepted.
With Google sign-in on, clients signed in with the password stop renewing within the hour (their access token
lapses and refresh is refused) and reconnect once through Google. Rotate `OAUTH_SIGNING_SECRET` to end every session
at once. A Google-signed client loses access at its next
refresh when its address leaves `OWNER_EMAILS`. Each sign-in decision is logged as one line (`event`
`google_sign_in`, `google_sign_in_refused` or `client_approved`, with the account and the client's host).

## Verification

```bash
BRIDGE_ORIGIN="https://your-service.up.railway.app"
curl --fail --silent --show-error "$BRIDGE_ORIGIN/health"
curl --fail --silent --show-error "$BRIDGE_ORIGIN/ready"
curl --silent --show-error --dump-header - --output /dev/null \
  --request POST --header 'Content-Type: application/json' \
  --data '{"jsonrpc":"2.0","id":1,"method":"tools/list"}' \
  "$BRIDGE_ORIGIN/"
```

Expected results are `{"status":"ok"}`, `{"status":"ready"}`, and HTTP 401 with a `WWW-Authenticate` protected-resource pointer.

The MCP endpoint `/` serves MCP 2026-07-28 and 2025-era clients (2025-11-25, 2025-06-18, 2025-03-26) on the same path; claude.ai and ChatGPT connectors negotiate 2025-11-25 today. An authenticated GET or DELETE there answers 405 (the server is stateless and opens no session or stream).

Complete the OAuth flow in each approved client. With writes enabled and both scope IDs set, `tools/list` exposes all 172 tools. With writes disabled, `tools/list` exposes 66 read-only tools (83 with `SHOPMONKEY_COMPANY_ID` and `SHOPMONKEY_LOCATION_ID` set) and omits write tools. Run a bounded provider read and compare its account/location identity to Shopmonkey.

## How a merge reaches production

**A merge does not deploy by itself.** Railway's GitHub App is not installed on this repository (Railway's check on
2026-12-15: autodeploy disabled, `NO_INSTALLATION`), so Railway never hears about a push. Whoever merges also deploys:
Railway MCP `redeploy` with the full merge `commitSha` (project `shopmonkey-mcp-bridge`, service `shopmonkey-mcp`), or
Deploy Latest Commit in the dashboard. The build takes about 45 seconds with the tests; then check that `/health`
answers the merged `commit`. v4.8.0 waited 22 minutes because nobody did this.

To make merges deploy: the owner installs the Railway GitHub App for this repository (GitHub, Settings, Applications),
then enables autodeploy on the service (Settings, Source, branch `master`) with Wait for CI on. The service source was
also pinned to commit `08f00f7` until 2026-12-15; that pin is gone.

After a release that adds a tool, start a new client session: an open one keeps the tool list it started with.

## Monitoring and restarts

- `railway.json` restarts the service when it crashes (`ON_FAILURE`, up to 10 times; `ALWAYS` is not available on
  Railway's free and trial plans) and gates each deploy on `/ready`, which needs a usable OAuth store and a non-empty
  tool list. Railway checks `/ready` only while a deploy goes live, not afterwards; a deploy that fails it never takes
  traffic and the previous deployment keeps serving.
- `/health` answers `version`, `commit` and `tools` (`listed`, `hash`) without calling Shopmonkey: after a deploy,
  check that `commit` is the merged commit and `tools.listed` is the expected count.
- With `SENTRY_DSN` set, Sentry receives crashes, unexpected tool faults, MCP request errors and Shopmonkey trouble
  (no answer, 5xx, 429 cool-down, key refused), at most one event per kind per 10 minutes, with no arguments, results,
  bodies, headers or IP addresses. Sentry emails new issues to the organization's members (free plan; no paid Sentry
  uptime monitor, CJ 2026-12-14). Downtime is caught by the 30-minute GitHub probe below.
- `.github/workflows/uptime.yml` probes `/ready` and `/health` every 30 minutes (three tries, 20 seconds apart). On a
  failure it opens one issue labeled `uptime`, or updates the open one, with the time (CT) and the status codes; when
  both answer 200 again it comments and closes it. It uses only the workflow's own token with `issues: write`. The URL
  is the repository variable `MCP_PUBLIC_URL`, defaulting to the current Railway URL; set the variable when the URL changes.
- The `server_status` tool shows the last Shopmonkey success and failure, a 429 cool-down and `keyRefused`, without
  calling Shopmonkey.
- `.github/workflows/webapp-drift.yml` compares the Shopmonkey web app's `/v3` paths with
  `src/catalog/webapp-paths.baseline.txt` every Monday and keeps one issue labeled `webapp-drift` open while they differ.
- With Issues turned off for the repository (GitHub answers 410), both workflows still fail the run when something is
  wrong, and GitHub's failed-run notice is the alert; the drift report is in the run summary. Turning Issues on adds the
  one open issue per problem.

## Controlled restart test

Before restart, obtain a client token and consume one authorization code. Restart the same deployed commit without changing `OAUTH_SIGNING_SECRET` or the volume. After restart:

- the access token must still list tools;
- the consumed authorization code must remain rejected;
- `/ready` must return HTTP 200.

## Owner approval

On a 2026-07-28 request whose client declares elicitation, a gated action (deletion, payment or refund, customer
message, appointment, webhook, user or role change, web-app write) is shown to the owner in an Approve / Reject form
and runs once, only on approve; `confirm: true` from the model is ignored there. Other clients keep `confirm: true`.
The approval state is signed with a key derived from `OAUTH_SIGNING_SECRET` (it survives a redeploy), bound to the
caller, valid 10 minutes, and single-use (`approval_nonce` table in the journal file, kept one day).

## Write journal

Every call of a tool that can write is journaled in `write-journal.sqlite` on the volume (beside the OAuth state), dry
runs and refusals included: time, tool, the signed-in account and client name, `dryRun`, `confirm`, the outcome,
`verified` when the tool reports it, the record IDs among its arguments, and each Shopmonkey write it made plus any
failed call (method, route template, path with IDs only, status, code); `uncertain` marks a write that may have been
applied. No argument values, bodies, results or error text. Rows older than 400 days are pruned.
Read it with the `get_write_journal` tool; `server_status` shows `journal.durable` (false means in memory only: a
restart loses it, and Sentry gets one event at startup).

## Shopmonkey rate limit and outages

Shopmonkey publishes no rate-limit numbers. The server reads the budget from each answer's rate-limit headers and,
when 10% or less of the minute is left, sends requests one turn apart at the limit's pace; a request whose turn is
further away than its caller can wait (30 s reads, 10 s writes) is refused rather than sent late. After a 429 with
`Retry-After` every request holds until the pause ends. After 5 failures in a row within a minute that show Shopmonkey
in trouble (no answer or a 5xx, on any route), requests are refused for 30 seconds, then one request probes. Every
refusal says "the request was not run": nothing was sent, the same call can be made later. `server_status.shopmonkey`
shows `rateLimit`, `pace` and `circuit`.

## Host and Origin check

The MCP endpoint answers only requests addressed to its own host (`EXTERNAL_URL`'s, plus loopback names, which Railway's
edge never routes) and refuses any request whose `Origin` header names another site: 403 `host not allowed` or
`origin not allowed`, before the token is checked. This stops DNS rebinding (MCP transport spec: servers must validate
`Origin`). A request with no `Origin` passes; Claude's and ChatGPT's connectors call from their servers, and their web
origins are allowed in case they ever call from a browser. `/health`, `/ready` and the OAuth pages are not checked.
`server_status.originGuard` counts refusals with the reason and time; the server log names the refused host and origin
(only well-formed names; anything else is logged as `(invalid)`). A legitimate caller that lands there goes into
`MCP_ALLOWED_HOSTS` or `MCP_ALLOWED_ORIGINS`; unusable entries in those lists are named in the log at start.

After a deploy, check that the MCP endpoint does not answer 403: `curl -s -o /dev/null -w '%{http_code}' -X POST
"$EXTERNAL_URL/"` must print 401 (no token), not 403. `/ready` cannot catch a proxy that changes the `Host` header.

## MCP conformance

`npm run build && npm run conformance` runs the official suite (`@modelcontextprotocol/conformance` 0.1.16, protocol
2025-06-18 and 2025-11-25) against the built server behind the same Host and Origin check; CI runs it on every PR.
`conformance-baseline.yml` lists the scenarios that fail by design, each with its reason. The suite has no 2026-07-28
scenarios yet; `src/tests/approval.test.ts` and `src/tests/mcp-protocol.test.ts` cover that era.

## Logs

The service writes one redacted JSON completion record per HTTP request containing request ID, method, pathname, status and duration. Query strings, headers, bodies, OAuth material, Shopmonkey payloads and customer data are excluded. A request the MCP handler refuses or fails to serve (wrong content type, malformed JSON-RPC or 2026-07-28 envelope, internal error) adds one plain `MCP request error: <message>` line; the message is the SDK's error text: it can quote the JSON-RPC method, a protocol header or a validation problem from the request, never the bearer token or a Shopmonkey payload.

## Rollback

1. Record the current and prior deployment IDs.
2. Back up the SQLite file before any future schema migration.
3. Restore the prior application deployment without deleting the volume.
4. If rolling back to v1, reconnect clients because v1 intentionally invalidates tokens on restart.

## Registry policy

The Railway URL is private infrastructure. Do not create `server.json`, set an npm `mcpName`, or publish this deployment to HAPI or the official MCP Registry. See [PRIVATE-REGISTRY-POLICY.md](PRIVATE-REGISTRY-POLICY.md).
