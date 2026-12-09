# Agent session continuity and browser/Runtime ownership

Transport session IDs identify transport connections, not durable Agent authority.
For newly opened workstreams, retain the private workstream_token returned by
workstream_open and supply it as workstream_id on every subsequent call.
Use the same private handle as resume_workstream_id after reconnect. The public
workstreamId in the monitor is not authority. The handle is signed by the
device-local persistent session authority and never belongs in telemetry.
Previously existing records retain their previous access contract; this release
does not silently migrate or grant control of their processes or tabs.

Standalone browser operations may instead retain the browser_session_token
returned by browser_agent_status. That capability only authorizes native
browser operations. A verified workstream capability can supply the native
browser owner and the Runtime session owner. Neither private capability grants
global extension maintenance. A missing identity is distinct from a disconnected
Chrome native host. A lost private handle cannot be recovered by guessing a
public ID. A new conversation requires the original private capability or a
separate authorized workstream.

The process controlToken is independently scoped to a particular managed
process. The original owner or a valid process capability may read output,
send input or stop that process. Never copy private tokens into project logs,
monitor screenshots, or public messages. Do not claim unowned processes.
A process ID by itself is not proof of authorization.

Native Chrome availability and Runtime isolated-browser availability are
separate provider states. Native Chrome does not accept file:// navigation.
For local websites use an authorized loopback HTTP preview. OS-level browser
launch is not proof that an Agent owns or can inspect a tab. The retired
browser_companion_status is not in the current server catalog; clients with
old cached tool definitions need a normal tool-list refresh.

Each invocation has its own interaction event ID; Runtime replay identifiers
remain independent. A request without a recorded response event has uncertain
outcome, not confirmed execution failure. Inspect the durable process, page
state or replay receipt before retrying. JSON response mode cannot prove client
delivery from a local response event. Service resource admission is bounded by
the Runtime's global pressure budget and workspace leases.

Acceptance: use both protocol versions, the actual Chromium extension executor,
native broker, controlled host restart, cross-owner denial, exact-URL tab reuse,
and actual process/service checks. Test-only relay and isolated candidate
versions are not evidence of installed production Chrome integration or actual
ChatGPT real-time voice execution. Production release remains subject to the
normal maintenance, health, work-drain and deployment gates.
