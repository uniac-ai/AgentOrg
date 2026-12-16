# AgentOrg for Mac 0.0.46

AgentOrg displays your dashboard in its own Mac window. You can run a coordinator on this Mac or connect to one you already use. The app bundles the frontend, local agent provider, computer service and Node.js. No separate npm or AgentComputer installation is needed. It runs on Apple silicon with macOS 14 or later.

## Install and start

Download `AgentOrg-0.0.46-mac-arm64.zip`, check its SHA-256 against `SHA256SUMS` and extract it into a new folder such as `~/Applications/AgentOrg 0.0.46/`. The earlier Terminal installer can replace `AgentOrg.app` if you put it directly in `/Applications` or `~/Applications`. Keep your existing app and data.

This build is ad-hoc signed and has no Apple notarization. macOS may warn or prevent opening it. Read [Apple’s guidance on opening apps](https://support.apple.com/en-us/102445).

Choose **Run on this Mac** or **Connect to an existing coordinator**. In **Team**, select **+** to open **Create**. The lower bar selects an available execution provider by default. If none is connected, **Create** stays disabled. If **Continue with ChatGPT** appears, complete sign-in in the selected provider’s browser. Return to AgentOrg to create an agent and send a message.

## Optional work folders

Work folders start off. Both **Desktop app** and **Desktop app with work folders** invitations give owner access and add the Mac as an execution provider. Only the second can also offer work folders. To share folders when connecting to another coordinator, use a fresh **Desktop app with work folders** invitation. Earlier pairings keep their existing access.

On the Mac, open **AgentOrg → This Mac…**, check the coordinator and turn on **Agent work folders**. In **Team**, select the agent. Under **Setup → Built from**, choose **Add a unit → Agent work folder**. Check the agent and Mac before choosing **Save**.

Each agent can have one work folder at a time. It can list, read and edit regular files at the top level of its own app-managed folder. This grant excludes subfolders, other Mac files, terminal access and screen control.

Remove the unit in **Setup** to withdraw access for one agent. Turn off **Agent work folders** to stop sharing from this Mac. You can keep chatting. Turning sharing back on requires a fresh grant for each agent. If a unit shows **Unavailable**, remove it before adding it again.

## Standalone roles and updates

The separate coordinator, frontend and Mac agent provider archives require Node.js 24. Follow the [setup instructions for this release](https://github.com/uniac-ai/AgentOrg/blob/desktop-v0.0.46/DESKTOP.md). Keep each role’s data outside its extracted folder.

To update, quit the app and extract the verified replacement into a new folder. Keep the previous app until you’ve checked the new one. To return to the earlier app, quit the new one first. Preserve both data folders and avoid opening newer state with an older version. This release does not migrate earlier homes.
