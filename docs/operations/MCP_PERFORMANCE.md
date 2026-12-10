# MCP performance: phase evidence

Use a stable owner and representative no-op/read, local file, short shell, and
browser workloads; do not conflate intentional process-output polling with
execution latency. Report platform, release SHA, sample count and p50/p95/p99.

The existing payload-free `mcp-call-timings.jsonl` now includes numeric fields
on legacy and modern requests:
- `totalMs`: observed MCP HTTP dispatch to response finish/close; excludes the
  external client/network interval and middleware preceding dispatch.
- `preflightMs`: transport/session setup before SDK dispatch.
- `toolMs`: tool callback wall time (binding through result serialization).
- `bindingMs`: identity/workstream binding (subset of beforeHandlerMs).
- `beforeHandlerMs`, `handlerMs`, `afterHandlerMs`: non-overlapping callback
  phases when a handler was reached. Post-handler includes continuity
  persistence and response telemetry. Failed authorization has no handler
  duration; absent evidence is not zero.
- `runtimeRpcMs` and `runtimeRpcCount`: sum and count of Runtime HTTP client
  calls; nested inside the callback, not additional wall time. Concurrent
  calls may overlap; their sum may exceed handler wall time.
- `queueMs`, `executeMs`: Runtime-reported values where present, not inferred.
- `waitingMs`: intentional process-output wait, as before.

No arguments, auth headers, private handles, paths or response body are added
to timing telemetry. The existing trace ID joins MCP response observations.
External tunnel and client overhead still require a matched caller-side
sample. Never attribute the residual to Cloudflare without evidence.

Reproduce the first local optimization with
`node scripts/benchmark-planner-hotpath.mjs <verified-baseline-root>`.
It uses only synthetic 5/30 MiB planner snapshots and verifies committed
observations survive a new store instance; production state is not modified.
The legacy no-op progress check now reuses the file-identity-validated snapshot.
Real pending boundary migration remains a fresh read and atomic write. No
approval, continuity checkpoint, audit or replay durability is dropped.


## Runtime RPC phase attribution

When the Runtime supplies an authenticated RPC response with `Server-Timing`,
the Desktop collector includes only the five allowlisted numeric metrics:
`runtimeServerMs`, `runtimeAccessMs`, `runtimeOperationMs`,
`runtimeReplayScopeMs` and `runtimeReplayOverheadMs`. All are sums across the
tool's RPCs. `runtimeMeasuredCount` identifies responses with a Runtime total;
absence is unknown, not zero. Server wall time ends before JSON serialization.
Replay overhead is the replay wrapper's wall duration minus locally observed
authorization/operation time; on joined duplicate requests this includes
waiting for the original operation and must not be interpreted as disk I/O.
Compare only matched, measured calls; Runtime HTTP transport overhead is a
residual, not a precise one-way network measurement. No raw header or payload
is persisted. This is internal instrumentation, not a new MCP tool schema.
