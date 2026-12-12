// Local owner operations. No agent, executor or model credentials cross this interface.
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { throughApp } from "@agentorg/person-cli";

export async function place({ home, agent, executor }) {
  if (!home || ((agent !== undefined || executor !== undefined) && (!agent || !executor)))
    throw new Error("Use --home DIR [--agent AGENT_ID --executor EXECUTOR_ID].");
  const read = (file) => readFileSync(join(resolve(home), file), "utf8").trim();
  if (read(".agentorg-coordinator") !== "1") throw new Error("Use a coordinator home.");
  const { url } = JSON.parse(read("app.json"));
  if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(url)) throw new Error("A local coordinator is required.");
  const call = agent
    ? { method: "move", input: { agent, executor } }
    : { method: "list", input: {} };
  if (
    (await throughApp({ url, token: read("cli-token") }, { slot: "placement", ...call })) ===
    "unreachable"
  )
    throw new Error("Start the coordinator with this home first.");
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { values } = parseArgs({
    options: { home: { type: "string" }, agent: { type: "string" }, executor: { type: "string" } },
  });
  await place(values);
}
