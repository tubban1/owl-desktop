# Agent Browser native downloads — Issue #126

## Root cause

Agent Browser 0.4.21 only associated downloads initiated through the explicit
browser_agent_download_file tool with an OWL owner. Downloads triggered by
web-app native buttons could finish inside Chrome while the workstream download
list remained empty.

## New behavior in extension 0.4.22

- During an authorized tab-scoped Chromium click, subscribe to the trusted
  Page.downloadWillBegin event. Verify the source tab and current owner before
  the click. No OS cursor or foreground change.
- Correlate that event with Chrome downloads.onCreated in either event order.
  Require one uniquely matching download URL, safe filename and start time.
  Trust the originating tab for app-generated blob or HTTPS CDN redirect URLs,
  not mere recency in global Chrome download history.
- Reject ambiguity, incognito and unrelated downloads without exposing them
  to other users or workstreams.
- Preserve download ownership after tab closes. Invalidate pending proofs on
  tab release and after a short TTL.
- Expose only ID, safe basename, bytes, state, errors, source origin and
  Chrome-reported file existence. Distinguish completed and exists. No raw
  absolute paths in agent-visible tool output.
- Allow the Native Host to prepare upload only after completion and existence
  in Chrome, followed by independent file checks and existing owner-approved
  directory/root, recipient-origin and upload-ticket authorization.
- No unrestricted filesystem grants, human-site permissions, or consent bypass.

## Automated coverage

- Created-before-proof and proof-before-created native event ordering.
- Blob URL and cross-origin CDN redirect initiated by trusted tab click.
- Reject unrelated downloads and ambiguous same-URL matches.
- Workstream owner isolation and preservation after tab close.
- Completed vs missing, dangerous and interrupted downloads.
- Trusted tab-scoped cursor click to approved Host staging and upload ticket.
- Existing explicitly started downloads and extension watchdog behavior.

## Live acceptance still required

On both macOS and Windows with extension 0.4.22 installed, create a ZIP in
signed-in ChatGPT, click the website's own Download button from an agent-owned
background tab, observe a tracked ID, verify completion and browser existence,
and prepare it for a user-approved local test upload. Also verify a human-tab
download remains invisible, interrupted downloads expose failure, and no
ambient browser download can be falsely attributed.

Automated tests simulate Chrome debugger and download events; they do not
establish live behavior of ChatGPT's authenticated web application. Keep the
GitHub issue open until the live two-host acceptance is documented.

## Deployment and limitations

Source changes alone do not update an installed Chrome extension. Activate
0.4.22 on each host and verify the loaded extension version before live E2E.
If Chromium does not emit Page.downloadWillBegin for a specific app download,
fail closed and report unverified rather than guessing workstream attribution.
Chrome's exists flag is not a Host file hash; the authorized Host validates
file stability during staging.
