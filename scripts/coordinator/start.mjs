// The standalone coordinator and its matching page. No implicit home, browser or provider.
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { startCoordinator } from "@agentorg/coordinator";
import { openBrowser } from "@agentorg/person-cli/browser";
import { configOf, coordinatorOptions } from "./config.js";
import { invitePipe } from "./place.mjs";

const root = fileURLToPath(new URL(".", import.meta.url));
const { version, agentorgRole } = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));

export async function start(options) {
  if (typeof options?.home !== "string" || !options.home)
    throw new Error("A coordinator home is required (--home DIR).");
  const config = configOf({ mode: "coordinator", ...options, home: resolve(options.home) });
  if (config.mode !== "coordinator") throw new Error("Use coordinator configuration.");
  return startCoordinator({
    ...coordinatorOptions(config, root, version),
    // Only the matched standalone role can offer an opt-in invite. Legacy packs omit the role.
    ...(agentorgRole === "coordinator" && { workFolders: true }),
  });
}

function fromFile(path) {
  try {
    return configOf(JSON.parse(readFileSync(path, "utf8")));
  } catch {
    throw new Error("Invalid AgentOrg configuration.");
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { values, tokens } = parseArgs({
    tokens: true,
    options: {
      home: { type: "string" },
      config: { type: "string" },
      open: { type: "boolean" },
      port: { type: "string" },
      "public-origin": { type: "string" },
      "no-frontend": { type: "boolean" },
      invite: { type: "string" },
    },
  });
  if (
    values.config !== undefined &&
    ([values.home, values.port, values["public-origin"]].some((v) => v !== undefined) ||
      tokens.filter((token) => token.kind === "option" && token.name === "config").length !== 1)
  )
    throw new Error("Use either --config FILE or --home DIR with startup options.");
  if (values.port !== undefined && !/^\d+$/.test(values.port))
    throw new Error("Use a numeric port.");
  const options =
    values.config !== undefined
      ? fromFile(values.config)
      : {
          home: values.home,
          port: values.port === undefined ? undefined : Number(values.port),
          publicOrigin: values["public-origin"],
        };
  if (values["no-frontend"]) {
    if (options.noFrontend === false || options.frontend)
      throw new Error("Conflicting frontend options.");
    options.noFrontend = true;
  }
  if (values.open && options.noFrontend) throw new Error("No frontend to open.");
  const deliver = values.invite === undefined ? undefined : invitePipe(values.invite);
  const app = await start(options);
  const stop = () => void app.close();
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  try {
    if (deliver) deliver(app.invite(values.invite));
    if (values.open && !(await openBrowser(app.signInUrl()))) throw new Error();
    console.log(`AgentOrg at ${app.url}`);
  } catch {
    await app.close();
    throw new Error("Could not hand off the coordinator.");
  }
  if ((await app.closed).lost) process.exitCode = 1;
}
