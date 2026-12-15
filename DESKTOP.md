# AgentOrg on Mac

The desktop app runs on Apple silicon with macOS 14 or later. The ZIP includes Node, a coordinator, the browser frontend and an execution provider. No global install or computer service is needed.

## Open the app

1. Download `AgentOrg-0.0.46-mac-arm64.zip` and `SHA256SUMS` from the same desktop release. In the download folder, run `shasum -a 256 AgentOrg-0.0.46-mac-arm64.zip` and compare the result with the ZIP entry in the checksum file.
2. Extract the ZIP into a new folder such as `~/Applications/AgentOrg 0.0.46/`. The earlier Terminal installer can replace `AgentOrg.app` placed directly in `/Applications` or `~/Applications`. Open `AgentOrg.app`. Check the release notes for signing status. macOS may warn that it cannot verify the developer. Only open software you trust. See [Apple’s guidance on opening downloaded apps](https://support.apple.com/en-us/102445).
3. Choose **Run on this Mac** to start a local coordinator, or **Connect to an existing coordinator** to use another one. For the latter, an owner opens **Settings → Account → Pair a device**, chooses **Desktop app** and selects **Get pairing code**. Enter the exact coordinator address and the one-use code on the Mac within two minutes. This grants owner access and adds the Mac as an execution provider.
4. Open Create. The lower bar selects an available execution provider. Choose another there if needed. With none connected, Create stays disabled.
5. Select **Continue with ChatGPT**. Finish sign-in in the system browser on the selected provider's Mac. Return to AgentOrg, name your agent, select **Create**, then send a message in the conversation. If the sign-in tab closes early, cancel in AgentOrg and retry. Signing in never submits your draft.

Use **Open AgentOrg** in the app to reopen the dashboard. Quit to stop the processes the app started. A remote coordinator keeps running. On the next launch choose the same mode and coordinator to reconnect. If the saved pairing is no longer valid, ask the owner for a fresh code. Re-pairing creates a new registration. It does not restore a revoked grant.

## Run separate processes

Use Node.js 24 for each standalone archive. The provider needs an Apple silicon Mac with a browser for plan sign-in. Use matching versions. From a clean folder containing all three archives, extract them separately.

```sh
mkdir coordinator frontend provider
tar -xzf agentorg-coordinator-0.0.46.tgz -C coordinator
tar -xzf agentorg-frontend-0.0.46.tgz -C frontend
tar -xzf agentorg-provider-0.0.46-mac-arm64.tgz -C provider
```

The coordinator can serve its included frontend. For example, run this command from the extraction folder.

```sh
node coordinator/agentorg/start.mjs --home "$PWD/data/coordinator" --port 43123 --open
```

For a separate frontend, run the following setup instead. Each process reads its own static JSON file at startup. Keep private data outside the extracted folders. Change the paths to absolute directories you own. Leave credentials and invitations out of the files.

`coordinator.json`

```json
{ "mode": "coordinator", "home": "/absolute/data/coordinator", "port": 43123, "noFrontend": true }
```

`frontend.json`

```json
{
  "mode": "frontend",
  "home": "/absolute/data/frontend",
  "port": 43124,
  "coordinator": "http://127.0.0.1:43123"
}
```

`provider.json`

```json
{
  "mode": "provider",
  "home": "/absolute/data/provider",
  "coordinator": "http://127.0.0.1:43123",
  "name": "Office Mac"
}
```

In the first terminal, leave the coordinator running.

```sh
node coordinator/agentorg/start.mjs --config coordinator.json
```

In a second terminal, issue an owner invitation directly into the new frontend. Substitute the same coordinator home used above. The short-lived command sends a one-use invitation through a private pipe. The frontend stays running.

```sh
sh -c 'node coordinator/agentorg/place.mjs --home /absolute/data/coordinator --invite frontend 3>&1 >/dev/null |
  node frontend/agentorg/run.mjs --config frontend.json --pair --open'
```

In a third terminal, issue an execution-only invitation directly into the provider.

```sh
sh -c 'node coordinator/agentorg/place.mjs --home /absolute/data/coordinator --invite provider 3>&1 >/dev/null |
  node provider/agentorg/run.mjs --config provider.json --pair'
```

Use a private pipe as shown. Never paste a code into a command, save it to a file or share it in logs. The first pairing works even when the coordinator has no browser assets. On later starts, keep the same coordinator address and run just the commands on the right without `--pair`. Stop a process with Control+C. After a coordinator outage, restart it first and reconnect the provider. A stopped agent stays stopped until you start it.

To serve a different copy of the matched frontend, set `frontend` to the absolute directory containing its `frontend.json` and assets. Omit `noFrontend` when serving assets on the coordinator. A listening port of zero chooses a free port. Use a stable positive port for paired restarts. No rebuild is needed to change a static configuration.

## Connect across computers

The examples use loopback on one machine. For another computer, configure the coordinator's `publicOrigin` as one exact HTTPS origin, such as `https://agents.example.org`. Use that origin as the client's `coordinator`. No path, trailing slash, query, fragment or embedded credentials. Use a trusted TLS reverse proxy on the coordinator machine, forwarding only to its loopback listener. Preserve Host and browser Origin. Support WebSocket upgrades on `/api`, `/live` and `/provider/hub`. Pass through `/provider/` pairing requests without redirects. Keep request bodies, authorization headers and private browser handoffs out of logs. Keep the internal Hub listener private.

## Manage access and data

Run these commands next to the active coordinator using its own home. Choose the ID from the list. Owner access and execution are separate entries. Revoking owner access ends the paired browser sessions. Revoking a provider ends its assignments. It does not delete conversations.

```sh
node coordinator/agentorg/place.mjs --home /absolute/data/coordinator --devices
node coordinator/agentorg/place.mjs --home /absolute/data/coordinator --revoke DEVICE_ID
```

For **Run on this Mac**, run the included command from the folder containing the open app. Use `--revoke DEVICE_ID` in place of `--devices` to remove access. For a connected Mac, use the existing coordinator's commands.

```sh
AgentOrg.app/Contents/MacOS/node AgentOrg.app/Contents/Resources/agentorg/place.mjs \
  --home "$HOME/Library/Application Support/AgentOrg Desktop/coordinator" --devices
```

The desktop stores data under `~/Library/Application Support/AgentOrg Desktop`. The coordinator owns agents, conversations, model choice and plugin state. The provider keeps its own ChatGPT sign-in. Replacing it does not move that account or the Mac's files. Reopen a compatible home with the same coordinator. To update, quit, replace the app or extracted program files with a matched set and keep the data directories separate.

If an earlier version stored agents on an executor, keep that home and use its original version to reopen it. Start this version with a new home. Existing agents and conversations are not imported.
