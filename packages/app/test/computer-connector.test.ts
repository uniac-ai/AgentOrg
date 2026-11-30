// The computer connector the app runs in process is AgentComputer's, from @agentorg/computer-sdk,
// and it carries its own copy of the contracts: the published @agentorg/sdk that package depends
// on. Each contract it declares as it joins must hash as the app's own copy does, both copies must
// take one zod, and an error made by its copy must be the app's.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { serveSocket } from "@agentorg/gateway";
import { Hub, listen, PERSON } from "@agentorg/hub";
import * as contracts from "@agentorg/interfaces";
import { kv, unitProvider } from "@agentorg/interfaces";
import { describeInterface, NotConnected, OutcomeUnknown, Refused } from "@agentorg/sdk";
import { connect } from "@agentorg/sdk/client";
import WebSocket from "ws";
import { startApp } from "../src/index.ts";

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "..");
const require = createRequire(import.meta.url);
const readJson = (path: string) => JSON.parse(readFileSync(path, "utf8"));
/** The folder of the package `name` resolves to from `from`, a file or a package.json. */
const packageOf = (from: string, name: string): string => {
  for (let at = dirname(createRequire(from).resolve(name)); at !== dirname(at); at = dirname(at))
    if (existsSync(join(at, "package.json")) && readJson(join(at, "package.json")).name === name)
      return realpathSync(at);
  throw new Error(`No package ${name} from ${from}`);
};
/** AgentComputer's SDK as the app finds it, and the @agentorg/sdk it depends on, found from there. */
const computerSdk = packageOf(fileURLToPath(import.meta.url), "@agentorg/computer-sdk");
const itsSdk = packageOf(join(computerSdk, "package.json"), "@agentorg/sdk");
const ownSdk = packageOf(fileURLToPath(import.meta.url), "@agentorg/sdk");
/** The connector's @agentorg/sdk, as AgentComputer's SDK imports it. */
const theirs = async () =>
  (await import(
    pathToFileURL(createRequire(join(computerSdk, "package.json")).resolve("@agentorg/sdk")).href
  )) as typeof import("@agentorg/sdk");

const until = async (condition: () => boolean | Promise<boolean>, what: string) => {
  for (const end = Date.now() + 60_000; !(await condition()); ) {
    if (Date.now() > end) assert.fail(`timed out waiting for ${what}`);
    await new Promise((done) => setTimeout(done, 20));
  }
};

/** What a test leaves behind, undone last first once it ends. */
const stack = (t: test.TestContext) => {
  const leaving: (() => unknown)[] = [];
  t.after(async () => {
    for (const leave of leaving.reverse()) await leave();
  });
  return leaving;
};

/** The browser Playwright installed for the tests. */
function headlessShell(): string {
  const at = process.env.PLAYWRIGHT_BROWSERS_PATH ?? "";
  for (const entry of existsSync(at) ? readdirSync(at) : [])
    if (entry.startsWith("chromium_headless_shell"))
      for (const inner of readdirSync(join(at, entry), { withFileTypes: true }))
        for (const file of ["chrome-headless-shell", "headless_shell"])
          if (inner.isDirectory() && existsSync(join(at, entry, inner.name, file)))
            return join(at, entry, inner.name, file);
  throw new Error(
    `No headless shell under ${at}: run npx playwright install --only-shell chromium`,
  );
}

test("the connector's copy of the contracts and the app's take one zod, at the one version both pin", () => {
  const { version } = readJson(join(computerSdk, "package.json"));
  assert.notEqual(itsSdk, ownSdk, "the connector's @agentorg/sdk is a copy of its own");
  const zodFrom = (dir: string) => createRequire(join(dir, "package.json")).resolve("zod");
  const found = {
    "AgentComputer's SDK": zodFrom(computerSdk),
    "the connector's @agentorg/sdk": zodFrom(itsSdk),
    "the app's @agentorg/sdk": zodFrom(ownSdk),
    "the app's contracts": zodFrom(
      packageOf(fileURLToPath(import.meta.url), "@agentorg/interfaces"),
    ),
    "the app": require.resolve("zod"),
  };
  const one = Object.values(found)[0];
  assert.deepEqual(
    found,
    Object.fromEntries(Object.keys(found).map((what) => [what, one])),
    `@agentorg/computer-sdk ${version} must find the app's zod`,
  );
  const zod = packageOf(join(computerSdk, "package.json"), "zod");
  const pins = {
    installed: readJson(join(zod, "package.json")).version,
    "AgentComputer's SDK": readJson(join(computerSdk, "package.json")).dependencies.zod,
    "the connector's @agentorg/sdk": readJson(join(itsSdk, "package.json")).dependencies.zod,
  };
  assert.match(pins.installed, /^\d+\.\d+\.\d+$/);
  assert.deepEqual(
    pins,
    Object.fromEntries(Object.keys(pins).map((what) => [what, pins.installed])),
  );
});

test("an error the connector's copy makes is the app's: to instanceof, to the app's SDK answering a call, and to the gateway", async (t) => {
  const copy = await theirs();
  assert.notEqual(copy.Refused, Refused, "the connector's copy is another module");
  const made = [
    new copy.Refused("unknown", "This provider has no unit nope."),
    new copy.NotConnected("computer"),
    new copy.OutcomeUnknown(),
  ];
  const [refused, notConnected, unknown] = made;
  assert.deepEqual(
    [
      refused instanceof Refused,
      notConnected instanceof NotConnected,
      unknown instanceof OutcomeUnknown,
    ],
    [true, true, true],
    "instanceof the app's Refused, NotConnected and OutcomeUnknown",
  );
  assert.equal(refused instanceof NotConnected, false);
  const bodies = [
    { name: "Refused", message: "This provider has no unit nope.", code: "unknown" },
    { name: "NotConnected", message: "computer is not connected." },
    { name: "OutcomeUnknown", message: unknown?.message },
  ];

  // A program of the app's copy whose handler throws them: its SDK answers each by its own name and
  // code, never as the handler failing, and its caller has the app's class.
  const leaving = stack(t);
  const home = mkdtempSync(join(tmpdir(), "agentorg-copies-"));
  leaving.push(() => rmSync(home, { recursive: true, force: true }));
  const hub = Hub.open(home);
  leaving.push(() => hub.state.close());
  const server = await listen(hub);
  leaving.push(() => server.close());
  const answering = hub.state.createActor(PERSON, { name: "Answers" });
  const answers = await connect({
    hubUrl: server.url,
    actorId: answering.actorId,
    credential: answering.credential,
    exports: { kv },
    start: (ctx) =>
      ctx.exports.kv.implement({
        get: async ({ key }) => {
          throw made[Number(key)];
        },
        set: async () => ({}),
        delete: async () => ({ deleted: false }),
        list: async () => ({ keys: [], next: null }),
      }),
  });
  leaving.push(() => answers.close());
  const asking = hub.state.createActor(PERSON, {
    name: "Asks",
    bindings: [{ slot: "kv", provider: answering.actorId, export: "kv" }],
  });
  const asks = await connect({
    hubUrl: server.url,
    actorId: asking.actorId,
    credential: asking.credential,
    slots: { kv },
  });
  leaving.push(() => asks.close());
  await until(() => asks.slots.kv.bound, "the caller's binding");
  const heard = await Promise.all(
    [0, 1, 2].map((key) =>
      asks.slots.kv.call.get({ key: String(key) }).then(
        () => assert.fail("answered"),
        (error: unknown) => error,
      ),
    ),
  );
  assert.ok(heard[0] instanceof Refused && heard[0].code === "unknown", String(heard[0]));
  assert.ok(heard[1] instanceof NotConnected, String(heard[1]));
  assert.ok(heard[2] instanceof OutcomeUnknown, String(heard[2]));
  assert.deepEqual(
    heard.map((error) => (error as Error).message),
    bodies.map((body, i) => (i === 1 ? "kv is not connected." : body.message)),
  );

  // The person's socket answers each as the gateway maps the app's own.
  const sent: { id: number; error?: unknown }[] = [];
  const served = serveSocket(
    { send: (text) => sent.push(JSON.parse(text)), close() {} },
    {
      person: {
        call: async (_slot, method) => {
          throw made[Number(method)];
        },
        subscribe: () => () => {},
      },
    },
  );
  for (const id of [1, 2, 3])
    served.receive(JSON.stringify({ id, op: "call", slot: "x", method: String(id - 1) }));
  await until(() => sent.length === 3, "the three answers");
  served.closed();
  assert.deepEqual(
    sent.sort((a, b) => a.id - b.id).map((one) => one.error),
    bodies,
  );
});

test("each contract the in-process connector declares as it joins hashes as the app's copy does, and a call it refuses reaches its caller as the app's Refused", async (t) => {
  const leaving = stack(t);
  const at = mkdtempSync(join(tmpdir(), "agentorg-connector-"));
  leaving.push(() => rmSync(at, { recursive: true, force: true }));
  const home = join(at, "home");
  const data = join(at, "service");
  const workspace = join(at, "workspace");
  mkdirSync(workspace);
  // AgentComputer's service, as the person runs it, so the computer unit makes a computer here.
  const service = spawn(
    process.execPath,
    [
      join(dirname(require.resolve("@agentorg/computer")), "agentcomputer.js"),
      "serve",
      "--listen",
      "127.0.0.1:0",
      "--data",
      data,
      "--browser-path",
      headlessShell(),
    ],
    { stdio: "ignore" },
  );
  leaving.push(async () => {
    if (service.exitCode === null) {
      service.kill("SIGTERM");
      await once(service, "exit");
    }
  });
  await until(() => existsSync(join(data, "server.json")), "the service to start");
  const app = await startApp({
    home,
    defaultPort: 0,
    firstRun: {
      log: () => {},
      // Nothing answers the web unit's server: its connection is made all the same.
      computer: { path: "", dataFolder: data, webUrl: "http://127.0.0.1:9/mcp", agentsFolder: at },
      assistant: false,
    },
  });
  leaving.push(() => app.close());
  const ran = await app.firstRun;
  const computers = ran?.computer as string;
  assert.ok(computers, "the connector started");
  // One Computers Actor, the one the home keeps for it.
  assert.deepEqual(
    app.hub.state
      .actors()
      .filter((one) => one.name === "Computers" && one.state !== "closed")
      .map((one) => one.actorId),
    [computers],
  );
  assert.equal(readJson(join(home, "programs", "computer.identity")).actorId, computers);
  assert.ok(app.hub.connected(computers));

  // An agent with the bundled template's computer and web, through the person's socket.
  const socket = new WebSocket(`${app.url.replace("http", "ws")}/api`, {
    headers: { Authorization: `Bearer ${readFileSync(join(home, "cli-token"), "utf8").trim()}` },
  });
  leaving.push(() => socket.close());
  await once(socket, "open");
  const created = await new Promise<{ result?: { agent?: string }; error?: unknown }>((done) => {
    socket.once("message", (data) => done(JSON.parse(String(data))));
    const values = { workspace, screen: "off", ownBrowser: "none" };
    const input = { template: "assistant", fill: [{ values }], name: "Helper" };
    socket.send(JSON.stringify({ id: 1, op: "call", slot: "agents", method: "create", input }));
  });
  assert.ok(created.result?.agent, JSON.stringify(created.error));

  // What each Actor the connector joins as declared in its hello, as the Hub keeps it: its own,
  // and each it made for the agent's computer and web.
  const db = new DatabaseSync(join(home, "hub.db"), { readOnly: true });
  const declared = (() => {
    try {
      const made = (
        db
          .prepare("SELECT details FROM audit WHERE actor = ? AND kind = 'actor.create'")
          .all(computers) as { details: string }[]
      ).map((row) => JSON.parse(row.details).actorId as string);
      return made.concat(computers).flatMap((actor) =>
        (
          db
            .prepare("SELECT side, name, iface FROM declarations WHERE actor = ? AND dynamic = 0")
            .all(actor) as { side: string; name: string; iface: string }[]
        ).map(({ side, name, iface }) => {
          const { id, hash } = JSON.parse(iface) as { id: string; hash: string };
          return { where: `${app.hub.state.named(actor)}'s ${side} ${name}`, id, hash };
        }),
      );
    } finally {
      db.close();
    }
  })();
  t.diagnostic(declared.map(({ where, id }) => `${where}: ${id}`).join("; "));
  // Its own Actor, the computer's capability and each connection joined.
  for (const id of ["hub.actors@1", "unit.provider@1", "capability@1", "tools@1"])
    assert.ok(
      declared.some((one) => one.id === id),
      `nothing of the connector declared ${id}`,
    );
  const committed = readJson(join(root, "packages", "interfaces", "test", "interface-hashes.json"));
  const own: Record<string, string> = {};
  for (const value of Object.values(contracts))
    if (
      typeof value === "object" &&
      value !== null &&
      (value as { kind?: unknown }).kind === "rpc"
    ) {
      const { id, hash } = describeInterface(value as never);
      own[id] = hash;
    }
  for (const { where, id, hash } of declared)
    assert.ok(
      hash === committed[id] && hash === own[id],
      `${where} is ${id}, which AgentComputer's connector hashes ${hash} and the app ${own[id] ?? "doesn't have"} (committed ${committed[id] ?? "none"}). ` +
        "A contract the connector speaks changes in this order: an @agentorg/sdk release with it first, " +
        "then AgentComputer's release built on that one, then the cli's pin of @agentorg/computer-sdk.",
    );

  // A program of the app's own copy, bound to the connector's units, asks for one it doesn't have:
  // the connector refuses it, and the caller has the app's Refused with the connector's code.
  const program = app.hub.state.createActor(PERSON, {
    name: "A program",
    bindings: [{ slot: "units", provider: computers, export: "provider" }],
  });
  const joined = await connect({
    hubUrl: app.hubUrl,
    actorId: program.actorId,
    credential: program.credential,
    slots: { units: unitProvider },
  });
  leaving.push(() => joined.close());
  await until(() => joined.slots.units.bound, "the program's binding");
  const refusal = await joined.slots.units.call
    .check({ unit: "nope", values: {}, secrets: [] })
    .then(
      () => assert.fail("the connector took a unit it doesn't have"),
      (error: unknown) => error as Refused,
    );
  assert.equal(Object.getPrototypeOf(refusal), Refused.prototype, String(refusal));
  assert.deepEqual(
    { code: refusal.code, message: refusal.message },
    { code: "unknown", message: "This provider has no unit nope." },
  );
});
