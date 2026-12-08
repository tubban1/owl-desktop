# OWL Agent Browser build identity

The Chrome manifest version alone is **not proof of which executable code is
running**. Before this change, two different source trees both reported
`0.4.21`.

## Release requirements

1. Every change to the extension's top-level executable/document assets must
   ship with a manifest version increase. `npm run verify:browser-release`
   fails if the latest extension change does not include a newer manifest
   version, or if modified extension source is uncommitted.
2. The build and the dev launcher generate
   `chrome-agent-native/build-identity.generated.mjs` from the committed
   Git SHA, manifest version, and SHA-256 of every executable/document source.
   The generated file is ignored by Git and distributed with the extension.
3. The Chrome MV3 service worker reads the committed build identity and
   independently hashes its own local extension sources. `extension_info`
   and the popup return an identity only if the running worker successfully
   verified the hash and manifest version.
4. The popup displays **Version · Commit · Build fingerprint**. An absent or
   stale stamp is shown as **Build identity unverified**. Never present disk
   matching alone as proof that Chrome loaded a new worker.
5. For a controlled reload, use the authorized OWL
   `browser_agent_reload_extension` capability with the exact expected
   manifest version. Verify a new worker instance and compare the live
   `browser_agent_extension_info.build.commit` and fingerprint with
   `npm run verify:browser-identity`. The reload preserves owned tabs and
   does not restart Chrome, switch the foreground tab, or replay commands.

### Commands

- `npm run prepare:browser-identity`: stamp current source (developer mode).
- `npm run verify:browser-identity`: check current stamp against source.
- `npm run verify:browser-build-identity`: run identity and failure-mode
  regression checks without touching Chrome.
- `npm run verify:browser-release`: enforce committed source and a strictly
  increased manifest version for a distributable release.

A version string by itself or a Native Messaging connection being healthy
does not satisfy a release's live identity acceptance criteria.
