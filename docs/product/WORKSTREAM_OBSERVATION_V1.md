# Local workstream observation — review candidate

Status: **not production-ready**. This is the first local vertical slice of the global observation mission, not a multi-device implementation.

## Evidence from existing architecture

- PlannerContinuationStore already persists interactive workstream and tool-outcome metadata; its local Monitor summary is not a scoped public observer interface.
- Runtime tasks.list covers persistent tasks, not interactive calls. Runtime listPersistentTasks reads/decrypts task records and can trigger interruption recovery. It is not a read-only high-frequency index.
- Desktop orchestration_snapshot is recovery-oriented; get_audit_log is a separate Runtime diagnostics projection.
- Existing workstream IDs can bind and resume execution. Do not publish them as observation identifiers. Existing Runtime task mutation and legacy diagnostic paths need a dedicated principal/ownership audit before a global observer rollout.

## MCP contract

workstream_observe is a bounded read-only projection with an independent local operator grant. No grant is created by the MCP tool. The exact permitted observer is an explicitly created workstream capability; authorized targets are an explicit bounded list. The operator grant is consulted on every query, including expiry and revocation. Observation references are keyed HMACs bound to the observer, not executable IDs. The tool does not return raw workstream/task IDs, goal text, labels, commands, arguments, paths, outputs, passwords, tokens, or arbitrary logs. It returns planner-reported counts/status and separately actual in-flight MCP call facts, known tool names and bounded persisted outcomes. Active-only means a live MCP handler is observed; absence is not proof that durable Runtime work is idle.

Queries are limited to 256 authorized targets, up to 100 rows per page and 12 recent/in-flight entries per row. A timestamp/ref cursor supports best-effort keyset paging of a changing dataset, not an immutable snapshot or guaranteed lossless event stream. updated_after is a polling filter, not a monotonic event cursor. No full log scanning; reuse the hot continuation snapshot and an in-memory set of active calls. The original store still rewrites its durable snapshot as before. A restart clears in-flight facts, not persisted outcomes.

## Local operator grant (review/testing only)

Place workstream-observation-grants.json next to planner-continuation.json in the Desktop state directory. POSIX file must be owned by the host user, mode 0600, regular and not a symbolic link. Use a randomly generated 32-byte hexadecimal HMAC key; never disclose it or grant-file contents through MCP. The JSON shape is:

```json
{
  "version": 1,
  "key": "<64 random hex characters>",
  "grants": [{
    "observerOwnerId": "<explicit observer workstream ID>",
    "targetOwnerIds": ["<explicit approved target owner ID>"],
    "expiresAt": "2099-01-01T00:00:00.000Z"
  }]
}
```

This file is an operator-only prototype, not a substitute for Desktop UI consent or independently authenticated account/tenant binding. Do not enable it in production until the operator-only control boundary is verified against all agent shell/filesystem access modes. Windows fails closed until an ACL-backed grant path is implemented.

## Validation and remaining gates

Targeted Mac test run: 29 passed, one Windows-only case skipped (7 test files, exit 0). Actual SDK tools/list fingerprint checked (152 definitions). Real isolated HTTP MCP clients exercise concurrent observation, denial, and non-bindable references, with a test-double Runtime backend. This is not evidence of two actual ChatGPT sessions or a production device federation.

Outstanding: Runtime incremental task/process/lease index, trusted authenticated principal binding and mutation audit, safe project/goal/phase metadata, durable event cursor/subscription, Windows ACL/consent path, Cloud/Worker federation with account-scoped transport and freshness, resource conflict projections, full regression and performance baseline, real two-chat/two-device acceptance and coordinated deployment. Do not merge or activate this candidate as completion of the global mission. No production grant, code deployment or service restart was performed.
