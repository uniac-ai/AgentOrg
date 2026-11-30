// The computer connector reaching the Mac app's service as an agent's computer does, with no
// model. scripts/mac-release-check.sh connector runs it on the Node installed with the core:
//
//   node scripts/mac-connector-check.mjs LAUNCHER HOME CORE RECORD
//
// LAUNCHER is the installed `agentorg`, HOME the home it names, CORE the core installed and RECORD
// the Mac app's server.json. It waits for the Assistant the core's first run makes and for its
// computer, which the first run adds once the Mac app's service answers if it made the Assistant
// before that, and checks that the connector keeps that computer on the Mac app's service. Then
// an Actor of its own, bound to that computer's tools and connected with the connector's own copy
// of the contracts from CORE, lists them, runs a command that changes nothing, and reads a file
// this puts in the computer's workspace. The Actor is closed at the end.
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const [launcher, home, core, record] = process.argv.slice(2);
const wait = (ms) => new Promise((done) => setTimeout(done, ms));
const readJson = (file) => {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return undefined;
  }
};
// One of the person's calls, through the running app, as `agentorg call` makes it.
const call = (slot, method, input) =>
  JSON.parse(
    execFileSync(launcher, ["call", slot, method, JSON.stringify(input)], { encoding: "utf8" }),
  );

async function check() {
  // The first Assistant, once the first run has made it with its computer bound. Made before the
  // Mac app's service answered, it is made without one, and its file says `computer: "waiting"`
  // until the computer is added, at the core's next look for the service. It looks again at
  // growing intervals, up to 30 seconds apart: a service that answers within the core's first 30
  // seconds is found by its 60th, so this waits 90.
  let made;
  let bound;
  for (const end = Date.now() + 90_000; !bound; await wait(500)) {
    made = readJson(join(home, "programs", "assistant.json"));
    if (made?.made === false)
      throw new Error("The first run made no Assistant: the home had an agent.");
    if (made?.computer === "not added")
      throw new Error(`The first run added no computer to the Assistant: ${JSON.stringify(made)}.`);
    if (made?.made && made.computer !== "waiting") {
      const { bindings } = call("bindings", "list", { actor: made.agent });
      bound = bindings.find((one) => one.consumer === made.agent && one.slot === "computer");
    }
    if (!bound && Date.now() > end)
      throw new Error(
        made?.made
          ? `The Assistant, ${made.agent}, had no computer bound within 90 seconds; its file says ${JSON.stringify(made)}.`
          : `The first run made no Assistant within 90 seconds${made ? `; it got this far: ${JSON.stringify(made)}` : ""}.`,
      );
  }
  console.log(
    `The Assistant's computer is ${bound.provider}'s ${bound.export}, ${bound.interface}.`,
  );
  console.log(
    `The first run's file says ${made.computer === undefined ? "nothing of its computer: it was made with it" : `computer: ${JSON.stringify(made.computer)}`}.`,
  );
  // The connector keeps which service the computer is on, and the endpoint it reaches there.
  const instance = Object.values(
    readJson(join(home, "programs", "computer", "instances.json")) ?? {},
  ).find((one) => one.links?.some((link) => link.actor === bound.provider));
  const link = instance?.links.find((one) => one.actor === bound.provider);
  const service = readJson(record);
  if (!instance?.computer?.service?.mac || !link || !service?.url)
    throw new Error("The connector doesn't keep that computer as one on the Mac app's service.");
  if (new URL(link.url).origin !== new URL(service.url).origin)
    throw new Error(
      `The computer is at ${new URL(link.url).origin}, not the Mac app's service, at ${service.url}.`,
    );
  console.log(
    `It is on the Mac app's service, ${JSON.stringify(instance.computer.service)}, at ${new URL(link.url).origin}, pid ${service.pid}.`,
  );

  const actor = call("actors", "create", {
    name: "Connector check",
    bindings: [{ slot: "computer", provider: bound.provider, export: bound.export }],
  });
  const from = createRequire(
    join(core, "node_modules", "@agentorg", "computer-sdk", "package.json"),
  );
  const { connect } = await import(pathToFileURL(from.resolve("@agentorg/sdk/client")).href);
  const { tools } = await import(pathToFileURL(from.resolve("@agentorg/sdk/interfaces")).href);
  const client = await connect({
    hubUrl: readFileSync(join(home, "url"), "utf8").trim(),
    actorId: actor.actorId,
    credential: actor.credential,
    slots: { computer: tools },
  });
  try {
    const computer = client.slots.computer;
    for (const end = Date.now() + 30_000; !computer.bound; await wait(200))
      if (Date.now() > end)
        throw new Error("The check's Actor wasn't bound to the computer within 30 seconds.");
    const { tools: listed } = await computer.call.list({});
    console.log(`Its tools: ${listed.map((one) => one.name).join(", ")}.`);
    const use = async (name, args) => {
      console.log(`> ${name} ${JSON.stringify(args)}`);
      const { output, failed } = await computer.call.call({ name, arguments: args });
      console.log(output);
      if (failed) throw new Error(`${name} failed.`);
      return output;
    };
    const ran = await use("exec_command", {
      cmd: 'printf "workspace=%s\\n" "$PWD"; sw_vers; id -un',
    });
    const workspace = /workspace=([^\n"\\]+)/.exec(ran)?.[1];
    if (!workspace) throw new Error("The command's output doesn't say its workspace.");
    // The file is put there from outside the connector, so it only reads.
    const name = `connector-check-${randomBytes(4).toString("hex")}.txt`;
    const line = `Read through the computer connector: ${randomBytes(8).toString("hex")}`;
    writeFileSync(join(workspace, name), `${line}\n`);
    try {
      const read = await use("read", { path: name });
      if (!read.includes(line)) throw new Error(`Reading ${name} didn't give what is in it.`);
    } finally {
      rmSync(join(workspace, name), { force: true });
    }
  } finally {
    client.close();
    try {
      call("actors", "close", { actorId: actor.actorId });
    } catch {
      // Said on stderr by agentorg call; what failed before it is the error.
    }
  }
  console.log(
    "The computer connector ran a command and read a file through the Mac app's service.",
  );
}

check().then(
  () => process.exit(0),
  (error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  },
);
