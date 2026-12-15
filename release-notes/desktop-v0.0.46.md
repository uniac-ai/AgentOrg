# AgentOrg for Mac 0.0.46

AgentOrg for Apple silicon brings the coordinator, frontend and local agent provider together in
one app. It includes Node.js and requires macOS 14 or later. You can run it from a folder you own
without installing npm or a background service.

Download `AgentOrg-0.0.46-mac-arm64.zip`, verify it against `SHA256SUMS` and extract it into a
new folder such as `~/Applications/AgentOrg 0.0.46/`. The earlier Terminal installer can replace
`AgentOrg.app` placed directly in `/Applications` or `~/Applications`. Keep any existing AgentOrg app
and its data. This build is ad-hoc signed and has no
Apple notarization. macOS may warn or prevent opening it. See [Apple’s guidance on opening
apps](https://support.apple.com/en-us/102445).

Choose **Run on this Mac** or **Connect to an existing coordinator**. In the frontend, the
execution provider picker defaults to an available provider. Create waits until one is available.
If **Continue with ChatGPT** appears, select it and complete sign-in in the provider’s browser.
Then create an agent and send a message. The computer service remains separate.

For an independent coordinator, frontend or Mac provider, choose the corresponding archive.
These require Node.js 24. Follow the [setup instructions for this
release](https://github.com/uniac-ai/AgentOrg/blob/desktop-v0.0.46/DESKTOP.md) and keep each role’s
data outside its extracted folder.

To update, quit the app and extract the verified replacement into a new folder. Keep the previous
app until you have checked the new one. To return to the earlier app, quit the new one first.
Preserve both data folders and avoid opening newer state with an older version. This release does
not migrate earlier homes.
