# Native Agent Browser owner continuity

## Root cause and protocol

The stable-owner gate originated with the native Chrome default (e4fad07).
The modern stateless MCP adapter (f01e53d) creates a new transport identity
for each request. Clients that omit a durable owner header therefore cannot
use native Chrome even when the extension is connected. A per-call Cloud
replay identity is not a durable browser identity either. Workstream IDs are
coordination references, not credentials for browser tabs.

## Client flow

1. Call `browser_agent_status`. Check `connected` independently of
   `ownerIdentity.available`. With no stable owner the result contains a
   signed private `browser_session_token`; `new_session:true` requests an
   independent browser session even when an older stable identity exists.
2. Pass the returned token to every native browser tool, including generic
   browser compatibility tools in native Chrome mode. Retain it in the
   current agent's private conversation context; do not include it in chat
   output, telemetry, checkpoint summaries, logs, or another agent's task.
3. `browser_agent_open` adopts only an exact URL match under the existing
   inactive-tab and ownership policy or creates a separate background tab.
   List, select, snapshot, capture, fill, click and close remain owner scoped.
4. Reconnect with the original token. A new token deliberately starts a
   separate owner namespace and does not recover another agent's tabs.
   `workstream_id` remains available for task observability but never
   authenticates browser tab ownership on its own.

A local persistent signing key in the Desktop user-data native-chrome
directory authenticates these tokens; it is independent of the MCP transport
and of Runtime task identity. The key is private to the device (POSIX 0600;
Windows user-profile ACL). Token identity is hashed before reaching the
extension. This does not grant local file, Runtime task, shell, or isolated
Chromium privileges. Global extension maintenance retains the stable legacy
owner/release path. Existing explicit logical-owner headers remain accepted
under the existing authenticated MCP ingress contract. Browser tokens are
bearer capabilities: loss requires an independently authorized recovery or
new session, never guessed identity. This does not sandbox other software
running as the same OS user with unrestricted access to Desktop state.

## Recovery and observability

- `CHROME_NATIVE_BRIDGE_UNAVAILABLE` / `NATIVE_EXTENSION_NOT_CONNECTED`:
  reconnect native host or extension.
- `OWNER_IDENTITY_UNSTABLE`: bootstrap a private browser session via status;
  do not treat transport connectivity as owner authorization.
- `BROWSER_SESSION_TOKEN_INVALID`: wrong, forged, or foreign-device token.
- `AGENT_TAB_NOT_SELECTED`: select/open a tab within the session.
- `AGENT_TAB_NOT_OWNED`: denied without revealing a foreign tab's URL/existence.
- `AGENT_TAB_CLOSED`: a formerly owned tab no longer exists.
- `NATIVE_EXTENSION_QUEUE_TIMEOUT`: no dispatch observed.
- `NATIVE_EXTENSION_ACK_TIMEOUT` / `NATIVE_EXTENSION_RESULT_TIMEOUT`:
  dispatch occurred; the side effect may have completed. Inspect current
  authorized page state before retrying. No automatic duplicate operation.

Interaction request/response events are server-side correlated records, not
a guarantee that the client UI received the result. Invalid workstream binding
is now recorded as a paired error event; schema rejection is still SDK-level.
Browser credentials are redacted from response previews and are not recorded
in request previews. The modern JSON transport does not deliver mid-call
notifications; use the HTTP response/trace and host event records to diagnose
delivery separately.

## Verification

- `node scripts/verify-mcp-catalog.mjs` (153 registered IDs, exact schema hash)
- `npx vitest run tests/mcp-browser-owner-session.test.mjs tests/browser-native-delivery-phase.test.mjs`
- `node scripts/verify-browser-owner-session-live.mjs` (isolated real Chromium,
  real broker, test-only extension relay; legacy and modern MCP).
  Use OWL_PLAYWRIGHT_MODULE / OWL_CHROMIUM_EXECUTABLE if needed on a device.

Production acceptance separately checks installed extension/Native Host,
actual running MCP revision on macOS and Windows, real ChatGPT connector
schema refresh, and normal text/voice clients. A real browser fixture or
passing CI does not establish production activation or voice-client coverage.
A full Chrome shutdown can clear chrome.storage.session; do not restore stale
tab IDs across a browser restart without fresh authorization and revalidation.
