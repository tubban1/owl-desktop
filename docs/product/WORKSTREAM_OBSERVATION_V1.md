# Signed local workstream observation

Status: candidate, not production release. Runtime PR #43 and Desktop PR #129 together implement the local observation boundary.

## Existing architecture and boundary

PlannerContinuationStore is the source of interactive workstream and tool-outcome metadata. Runtime task/process/lease records remain authoritative persisted execution evidence. The Runtime observation index hydrates once per store root and updates only after successful record writes/deletes; it does not read full logs for queries. It is process-local, not a cross-process or cloud index. Current records may be persisted evidence rather than verified live OS execution. Workstream in-flight calls are live handler observations, while status/counts may be planner-reported. Do not infer active execution from an active planner status alone.

## MCP usage

Open a stable workstream, then in Desktop Settings > Local workstream observation select that observer and the target workstreams and explicitly confirm a one-hour read-only grant. Only current signed-account-bound workstreams are selectable. Existing unknown historical owners are excluded, not reassigned. The grant is Ed25519 signed with the existing OS-encrypted Desktop approval key and validated against the Runtime startup-pinned key and actual current device/account lease. No MCP tool can create a grant. Windows uses the same signature check, not unsigned ACL-based grants. A mismatched or unavailable signed account denies access to bound records.

Call workstream_observe with own workstream_id. kind=workstream (default) returns safe planner counters/status, live tool names, bounded recent outcomes; kind=task/process/lease returns persisted execution records, step counts, resource references, and bounded incremental event cursor. Filters include status, active_only, updated_after, observation_ref, cursor, limit; client_kind only for workstream, after_event only Runtime kinds. Runtime pagination cursor is encrypted and scoped to the grant and filters. The 2048 event ring resets across restart; requery the current snapshot on resetRequired. Pagination is best-effort across mutations, not an immutable snapshot. Observation refs are HMACs scoped to the observer and grant, not executable owner/task/process IDs. No arbitrary goal/label text, raw IDs, paths, commands, parameters, results, logs, or credentials are included.

Revocation removes local grant and rejects an in-flight query result if the grant changed. Direct Runtime bearer API is a privileged internal boundary; a copied signed grant and privileged Runtime bearer could be used until expiry. Grant JSON is a trusted host-owned file, not a public operator editing interface. Runtime audit records contain outcome/duration only, not scope or query. No production grant is created by tests. A host with compromised OS account or privileged internal API credentials is not an isolation boundary.

## Validation

Mac actual isolated Runtime and Desktop HTTP/MCP integration: three independent official SDK clients; actual signed account lease; 51 checks, actual task state change, managed process, workspace conflict, cross-tenant denial, owner mutation refusal, observation ref equality and revocation. Runtime typecheck, HTTP client, orchestration, process control, concurrency regressions passed. Desktop targeted tests and actual SDK catalog 154 tools, TypeScript and build passed.

Outstanding release gates: multi-device Cloud/Worker observation federation, actual two independent ChatGPT conversation production acceptance, production coordinated release; cross-process index coherence, durable event log, safe rich metadata and broader large-history performance. Do not treat local integration as production global deployment. No service restart was performed.
