# Offline NAS / travel operations

Runtime state, Desktop releases, tool dependencies, and active development
worktrees belong on the local system disk. A remote volume is an optional
workspace, not a prerequisite for local execution.

- Do not move Runtime state or release trees onto SMB.
- Keep NAS selections as explicit authorization; do not silently widen them.
- Before intentional disconnect, finish or pause NAS writers and unmount
  cleanly. Do not create replacement directories under the missing mount.
- Use local worktrees for portable development. Copy only needed authorized
  source assets and verify checksums. Do not automatically synchronize private
  data to cloud storage or overwrite the NAS after reconnect.
- A home device with fresh Cloud heartbeat, Runtime availability, authorized
  NAS path, and working network can execute explicit NAS-dependent tasks.
  Cloud queue acceptance is not proof of execution. An offline home device
  cannot substitute for local NAS access.
- During travel, if the installed Runtime predates the workspace isolation
  patch, temporarily remove the external-volume roots using Desktop's folder
  settings and verify the applied configuration. Restore only the original
  roots after mounting the NAS again.
- Verify local reads/writes, workspace locks, and a local shell operation with
  NAS disconnected before declaring a travel configuration ready.
- Direct internet exposure of SMB is not required or recommended.

The Runtime workspace isolation regression injects ETIMEDOUT for an unrelated
root and asserts zero NAS probes for local operations. Alias-only fallback can
still require resolving remote roots. This test does not claim that a real
disconnected SMB mount has been exercised or that all remote operations are
available. Retain the existing dual-device rollout and recovery safeguards.
