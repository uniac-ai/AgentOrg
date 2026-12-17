// node run.mjs --config FILE [--pair] [--open]
// The pairing envelope is read only from a private pipe. Saved devices reconnect without it.
import { fstatSync, readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { configOf, PairingError, startDistribution } from "@agentorg/cli/distribution";

async function pairing(origin, signal) {
  const pipe = fstatSync(0);
  if (!origin || (!pipe.isFIFO() && !pipe.isSocket())) throw new PairingError();
  let text = "";
  const cancel = () => process.stdin.destroy();
  signal.addEventListener("abort", cancel, { once: true });
  try {
    process.stdin.setEncoding("utf8");
    for await (const part of process.stdin) {
      text += part;
      if (text.length > 8192) throw new PairingError();
    }
  } finally {
    signal.removeEventListener("abort", cancel);
  }
  signal.throwIfAborted();
  const input = JSON.parse(text);
  if (
    input?.origin !== origin ||
    typeof input.code !== "string" ||
    !input.code ||
    Object.keys(input).length !== 2
  )
    throw new PairingError();
  return input.code;
}

let app;
let stopping = false;
const shutdown = new AbortController();
const stop = () => {
  stopping = true;
  shutdown.abort();
  void app?.close().catch(() => {
    process.exitCode = 1;
  });
};
process.once("SIGINT", stop);
process.once("SIGTERM", stop);
try {
  const { values, tokens } = parseArgs({
    tokens: true,
    options: { config: { type: "string" }, pair: { type: "boolean" }, open: { type: "boolean" } },
  });
  if (
    !values.config ||
    tokens.filter((token) => token.kind === "option" && token.name === "config").length !== 1
  )
    throw new Error();
  const config = configOf(JSON.parse(readFileSync(values.config, "utf8")));
  const { agentorgRole } = JSON.parse(
    readFileSync(new URL("./package.json", import.meta.url), "utf8"),
  );
  if ((config.mode !== "frontend" && config.mode !== "provider") || config.mode !== agentorgRole)
    throw new Error();
  if (values.open && config.mode === "provider") throw new Error();
  const code = values.pair ? await pairing(config.coordinator, shutdown.signal) : undefined;
  shutdown.signal.throwIfAborted();
  app = await startDistribution(config, { code, shutdown });
  shutdown.signal.throwIfAborted();
  if (values.open && !(await app.open())) throw new Error();
  shutdown.signal.throwIfAborted();
  console.log(app.url ? `AgentOrg at ${app.url}` : "AgentOrg provider ready.");
  if ((await app.closed).lost) process.exitCode = 1;
} catch (error) {
  if (!stopping) {
    console.error(error instanceof PairingError ? "Pairing failed." : "Could not start AgentOrg.");
    process.exitCode = 1;
  }
} finally {
  process.off("SIGINT", stop);
  process.off("SIGTERM", stop);
  await app?.close().catch(() => {
    process.exitCode = 1;
  });
}
