import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import {
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { Hub, listen, PERSON } from "@agentorg/hub";
import {
  capabilityProvider,
  hubActors,
  hubExports,
  hubGrants,
  tools,
  unitProvider,
} from "@agentorg/interfaces";
import { Refused } from "@agentorg/sdk";
import { connect } from "@agentorg/sdk/client";
import { McpServer, WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/server";
import { z } from "zod";
import { Connection, type Timing } from "../src/connections.ts";
import { startMcpProvider } from "../src/index.ts";

const fixture = join(dirname(fileURLToPath(import.meta.url)), "fixtures", "server.js");
const command = { command: process.execPath, args: [fixture] };
const refused = (code: string) => (error: unknown) =>
  error instanceof Refused && error.code === code;
const until = async (condition: () => boolean | Promise<boolean>, ms = 20_000) => {
  for (let waited = 0; !(await condition()); waited += 20) {
    if (waited > ms) throw new Error("timed out waiting");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
};

/** A Hub, the person on it, and a way to start the provider on one private folder. */
async function setup(t: test.TestContext, timing?: Timing) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "agentorg-mcp-")));
  const home = join(root, "home");
  const dir = join(root, "provider");
  const hub = Hub.open(home);
  const server = await listen(hub);
  const leaving: (() => void | Promise<void>)[] = [];
  t.after(async () => {
    for (const leave of leaving.reverse()) await leave();
    await server.close();
    hub.close();
    rmSync(root, { recursive: true, force: true });
  });
  const person = await connect({
    hubUrl: server.url,
    actorId: PERSON,
    credential: readFileSync(join(home, "person-credential"), "utf8").trim(),
    slots: { actors: hubActors, grants: hubGrants, exports: hubExports },
    declare: false,
  });
  leaving.push(() => person.close());
  const logged: string[] = [];
  const note = (message: string, fields?: unknown) => {
    logged.push(`${message} ${JSON.stringify(fields ?? {})}`);
  };
  const made = hub.state.createActor(PERSON, {
    name: "MCP",
    bindings: [{ slot: "actors", provider: "hub", export: "actors" }],
  });
  const start = () =>
    startMcpProvider({
      hubUrl: server.url,
      actorId: made.actorId,
      credential: made.credential as string,
      dir,
      log: { info: note, warn: note, error: note },
      ...(timing ? { timing } : {}),
    });
  const provider = { current: await start() };
  leaving.push(() => provider.current.close());
  const asked = hub.state.createActor(PERSON, {
    name: "Asks",
    bindings: [{ slot: "mcp", provider: made.actorId, export: "provider" }],
  });
  const caller = await connect({
    hubUrl: server.url,
    actorId: asked.actorId,
    credential: asked.credential as string,
    slots: { mcp: unitProvider },
  });
  leaving.push(() => caller.close());
  await until(() => caller.slots.mcp.bound);
  const units = caller.slots.mcp.call;
  /** A connection as one is made and read: the unit's instance is its connection. */
  const mcp = {
    async create(input: {
      kind: string;
      params: Record<string, unknown>;
      secrets?: Record<string, string>;
      name: string;
    }) {
      const { connections } = await units.apply({
        unit: input.kind,
        values: { ...input.params, slot: "tools" } as never,
        secrets: input.secrets ?? {},
        needs: {},
        agent: "person",
        name: input.name,
      });
      const made = connections[0] as (typeof connections)[number];
      return { connection: made.connection, target: made.target };
    },
    async status({ connection }: { connection: string }) {
      const { connections } = await units.status({ instance: connection });
      const { connection: _, ...status } = connections[0] as (typeof connections)[number];
      return status;
    },
    remove: ({ connection }: { connection: string }) => units.remove({ instance: connection }),
  };

  /** An Actor bound to a connection's `tools`, counting what it hears. */
  const consumerOf = async (connection: string) => {
    const user = hub.state.createActor(PERSON, {
      name: `User ${randomUUID()}`,
      bindings: [{ slot: "tools", provider: connection, export: "tools" }],
    });
    const heard = { changed: 0 };
    const client = await connect({
      hubUrl: server.url,
      actorId: user.actorId,
      credential: user.credential as string,
      slots: { tools },
      start(ctx) {
        ctx.slots.tools.on("changed", () => {
          heard.changed += 1;
        });
      },
    });
    leaving.push(() => client.close());
    await until(() => client.slots.tools.bound);
    // Bound first, then subscribed: nothing says when that has reached the provider.
    await new Promise((resolve) => setTimeout(resolve, 200));
    return { call: client.slots.tools.call, heard };
  };
  const connected = (connection: string) =>
    until(async () => (await mcp.status({ connection })).state === "connected");
  /** The provider's `capability.provider@1`, as management reaches it. */
  const capabilitiesOf = async () => {
    const manages = hub.state.createActor(PERSON, {
      name: "Manages",
      bindings: [{ slot: "capabilities", provider: made.actorId, export: "capabilities" }],
    });
    const client = await connect({
      hubUrl: server.url,
      actorId: manages.actorId,
      credential: manages.credential as string,
      slots: { capabilities: capabilityProvider },
    });
    leaving.push(() => client.close());
    await until(() => client.slots.capabilities.bound);
    return client.slots.capabilities.call;
  };
  return {
    hub,
    person,
    mcp,
    units,
    dir,
    logged,
    provider,
    start,
    consumerOf,
    connected,
    capabilitiesOf,
  };
}

test("the provider offers its two kinds as units, each making one connection", async (t) => {
  const { units } = await setup(t);
  const offered = (await units.units({})).units;
  assert.deepEqual(
    offered.map((unit) => [unit.id, unit.gives.slots, unit.needs]),
    [
      ["url", [{ field: "slot" }], []],
      ["command", [{ field: "slot" }], []],
    ],
  );
  assert.deepEqual(
    offered.map((unit) => unit.form.map((field) => field.title)),
    [
      ["Address", "Token", "Public addresses only", "Name"],
      ["Command", "Arguments", "Working folder", "Secrets", "Name"],
    ],
  );
  // What each field says, for agents: an address reached, a program run.
  assert.deepEqual(
    offered.map((unit) => unit.form.map((field) => field.authority ?? null)),
    [
      ["contacts", null, null, null],
      ["runs", "runs", "runs", null, null],
    ],
  );
  await assert.rejects(
    units.skill({ unit: "url", name: "x", path: "SKILL.md" }),
    refused("unknown"),
  );
});

test("what doesn't fit its kind is refused", async (t) => {
  const { mcp } = await setup(t);
  await assert.rejects(mcp.create({ kind: "smoke", params: {}, name: "X" }), refused("invalid"));
  await assert.rejects(mcp.create({ kind: "url", params: {}, name: "X" }), refused("invalid"));
  await assert.rejects(
    mcp.create({ kind: "url", params: { url: "ftp://example.com/" }, name: "X" }),
    refused("invalid"),
  );
  await assert.rejects(
    mcp.create({ kind: "command", params: { command: "x", shell: true }, name: "X" }),
    refused("invalid"),
  );
  await assert.rejects(
    mcp.create({ kind: "url", params: { url: "https://u:p@example.com/" }, name: "X" }),
    refused("invalid"),
  );
  await assert.rejects(
    mcp.create({
      kind: "url",
      params: { url: "https://example.com/" },
      secrets: { other: "value-kept-out" },
      name: "X",
    }),
    (error: Error) => refused("invalid")(error) && !error.message.includes("value-kept-out"),
  );
  // A token never goes over plain http to another machine.
  await assert.rejects(
    mcp.create({
      kind: "url",
      params: { url: "http://example.com/" },
      secrets: { token: "t" },
      name: "X",
    }),
    refused("invalid"),
  );
});

test("a public-only connection to this machine is refused before it's made", async (t) => {
  const { units } = await setup(t);
  await assert.rejects(
    units.apply({
      unit: "url",
      values: { url: "https://127.0.0.1:9/mcp", public: true, slot: "tools" },
      secrets: {},
      needs: {},
      agent: "person",
      name: "Home",
    }),
    (error: unknown) => refused("invalid")(error) && /public internet/.test(String(error)),
  );
});

test("its own check says what can't connect, without being given a secret", async (t) => {
  const { units } = await setup(t);
  const check = (unit: string, values: object, secrets: string[] = []) =>
    units.check({ unit, values: { ...values, slot: "a" } as never, secrets });
  assert.deepEqual((await check("url", { url: "https://x.example/" }, ["token"])).problems, []);
  assert.equal((await check("url", { url: "ftp://x.example/" })).problems.length, 1);
  assert.match(
    (await check("url", { url: "http://x.example/" }, ["token"])).problems[0]?.message as string,
    /only over https/,
  );
  assert.deepEqual(
    (await check("command", { command: "x" }, ["agentorgEnvironmentLines"])).problems,
    [],
  );
});

test("a command's secrets come as lines or by name, and are its environment", async (t) => {
  const { mcp, units, connected, dir } = await setup(t);
  const secret = `value=${randomUUID()}`;
  const made = await units.apply({
    unit: "command",
    values: { ...command, slot: "tools" },
    secrets: { agentorgEnvironmentLines: `FIRST=${secret}\r\n\nSECOND=2\n` },
    needs: {},
    agent: "person",
    name: "Lines",
  });
  await connected(made.instance);
  const kept = JSON.parse(readFileSync(join(dir, "connections.json"), "utf8"));
  assert.deepEqual(kept[made.instance].secrets, { FIRST: secret, SECOND: "2" });
  assert.deepEqual(kept[made.instance].params, command, "its name isn't a parameter");
  await assert.rejects(
    units.apply({
      unit: "command",
      values: { ...command, slot: "tools" },
      secrets: { agentorgEnvironmentLines: "no equals sign" },
      needs: {},
      agent: "person",
      name: "Bad",
    }),
    (error: unknown) =>
      refused("invalid")(error) && !(error as Error).message.includes("no equals"),
  );
  await mcp.remove({ connection: made.instance });
  // A variable called `env` is one like any other.
  const plain = await mcp.create({
    kind: "command",
    params: command,
    secrets: { env: "plainvalue" },
    name: "Named env",
  });
  const after = JSON.parse(readFileSync(join(dir, "connections.json"), "utf8"));
  assert.deepEqual(after[plain.connection].secrets, { env: "plainvalue" });
  await mcp.remove(plain);
});

test("a server connected by hand shows in hub.exports as tools@1, and its tools run", async (t) => {
  const { person, mcp, consumerOf, connected } = await setup(t);
  process.env.AGENTORG_TEST_KEPT = "kept";
  t.after(() => {
    delete process.env.AGENTORG_TEST_KEPT;
  });
  const { connection, target } = await mcp.create({
    kind: "command",
    params: command,
    secrets: { AGENTORG_TEST_GIVEN: "given" },
    name: "Fixture",
  });
  assert.equal(target, `${process.execPath} ${fixture}`);

  const { exports } = await person.slots.exports.call.list({ actor: connection });
  assert.deepEqual(
    exports.map((e) => [e.export, e.interface]),
    [["tools", "tools@1"]],
  );
  const actor = await person.slots.actors.call.get({ actorId: connection });
  assert.equal(actor.name, "Fixture");
  assert.equal(actor.package, "external");

  await connected(connection);
  const status = await mcp.status({ connection });
  assert.deepEqual(
    status.tools.map((tool) => tool.name),
    ["echo", "refuse", "env", "grow", "pid", "look", "pair", "wide", "die"],
  );
  const { call } = await consumerOf(connection);
  const listed = await call.list({});
  const echo = listed.tools.find((tool) => tool.name === "echo");
  assert.equal(echo?.description, "Says it back.");
  assert.equal(echo?.inputSchema.type, "object");
  assert.deepEqual(await call.call({ name: "echo", arguments: { text: "hi" } }), { output: "hi" });
  // A tool that failed answers, for the model to read; a tool that isn't there is refused.
  assert.deepEqual(await call.call({ name: "refuse", arguments: {} }), {
    output: "It can't be done.",
    failed: true,
  });
  await assert.rejects(call.call({ name: "nothing", arguments: {} }), refused("unknown"));
  const invalid = await call.call({ name: "echo", arguments: { text: 1 } });
  assert.equal(invalid.failed, true);
  // The server gets its secrets as variables, and none of the provider's own.
  const variable = (name: string) => call.call({ name: "env", arguments: { name } });
  assert.equal((await variable("AGENTORG_TEST_GIVEN")).output, "given");
  assert.equal((await variable("AGENTORG_TEST_KEPT")).output, "(unset)");
  // A picture comes as one, as many as a message carries; one over the cap, past that many, or
  // of a kind a model can't read, as a line before the text; an empty one, not at all.
  assert.deepEqual(await call.call({ name: "look", arguments: {} }), {
    output: [
      "(A picture, left out: too large.)",
      "(A picture, left out: too many.)",
      "(A picture, left out: image/tiff isn't one a model reads.)",
      "A screen.",
    ].join("\n"),
    images: Array.from({ length: 8 }, () => ({ mediaType: "image/png", data: "iVBORw0KGgo=" })),
  });
  // Together they stay within one picture's cap, and within what the words leave of the frame.
  const pair = await call.call({ name: "pair", arguments: {} });
  assert.deepEqual(
    [pair.output, pair.images?.map(({ data }) => data[0])],
    ["(A picture, left out: too large.)", ["B"]],
  );
  const wide = await call.call({ name: "wide", arguments: {} });
  assert.deepEqual(
    [wide.output.slice(0, 33), wide.images],
    ["(A picture, left out: too large.)", undefined],
  );
});

test("changed fires when the server's tools change, and when it goes and comes back", async (t) => {
  // The first retry is put off, so the time the server is away can be looked at.
  const { mcp, consumerOf, connected } = await setup(t, { firstDelayMs: 3_000 });
  const { connection } = await mcp.create({ kind: "command", params: command, name: "Fixture" });
  await connected(connection);
  const { call, heard } = await consumerOf(connection);
  assert.equal(heard.changed, 0);

  await call.call({ name: "grow", arguments: {} });
  await until(() => heard.changed === 1);
  assert.ok((await call.list({})).tools.some((tool) => tool.name === "grown"));
  assert.ok((await mcp.status({ connection })).tools.some((tool) => tool.name === "grown"));

  // The server dies: its tools are gone and calls say so, until the provider has it back.
  await call.call({ name: "die", arguments: {} });
  await until(() => heard.changed === 2);
  const down = await mcp.status({ connection });
  assert.equal(down.state, "down");
  assert.ok(down.detail);
  assert.deepEqual(down.tools, []);
  await assert.rejects(call.list({}), refused("not_connected"));
  await assert.rejects(
    call.call({ name: "echo", arguments: { text: "x" } }),
    refused("not_connected"),
  );
  await until(() => heard.changed === 3);
  await connected(connection);
  assert.deepEqual(await call.call({ name: "echo", arguments: { text: "back" } }), {
    output: "back",
  });
});

/**
 * A real MCP server over HTTP that takes only one bearer token, with a session for each client.
 * `restart` starts it again at the same address, knowing no session it had: a request in one it
 * doesn't know goes to the newest it began, or to a new one if it has none yet, which say so in
 * the MCP SDK's own words.
 */
async function httpServer(t: test.TestContext, token: string) {
  type Transport = WebStandardStreamableHTTPServerTransport;
  let sessions = new Map<string, Transport>();
  let newest: Transport | undefined;
  /** A server for the next client that begins a session. */
  const serve = async () => {
    const mcp = new McpServer({ name: "http-fixture", version: "1.0.0" });
    mcp.registerTool(
      "ping",
      { description: "Answers.", inputSchema: { n: z.number() } },
      ({ n }) => ({
        content: [{ type: "text", text: `pong ${n}` }],
      }),
    );
    const transport: Transport = new WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: () => randomUUID(),
      onsessioninitialized: (id) => {
        sessions.set(id, transport);
        newest = transport;
      },
    });
    await mcp.connect(transport);
    return transport;
  };
  let fresh = await serve();
  const server = createServer(async (request, response) => {
    if (request.headers.authorization !== `Bearer ${token}`)
      return void response.writeHead(401).end();
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk as Buffer);
    const id = request.headers["mcp-session-id"];
    const transport = typeof id !== "string" ? fresh : (sessions.get(id) ?? newest ?? fresh);
    const reply = await transport.handleRequest(
      new Request(`http://127.0.0.1${request.url}`, {
        method: request.method as string,
        headers: request.headers as Record<string, string>,
        ...(chunks.length ? { body: Buffer.concat(chunks) } : {}),
      }),
    );
    // Once it has begun a session, the next client gets a server of its own.
    if (transport === fresh && newest === fresh) fresh = await serve();
    response.writeHead(reply.status, Object.fromEntries(reply.headers));
    if (reply.body) for await (const chunk of reply.body) response.write(chunk);
    response.end();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  const stop = () => {
    server.closeAllConnections();
    server.close();
  };
  t.after(stop);
  const restart = async () => {
    sessions = new Map();
    newest = undefined;
    fresh = await serve();
  };
  return {
    url: `http://127.0.0.1:${port}/mcp`,
    stop,
    restart,
    /** Back at the same address after `stop`, as a service started again is. */
    async listenAgain() {
      await restart();
      await new Promise<void>((resolve) => server.listen(port, "127.0.0.1", resolve));
    },
  };
}

test("a url connection whose server forgot its session, as after starting again, is made again at the call that finds it", async (t) => {
  // Its next ping is far off: only the call can find it.
  const { mcp, consumerOf, connected } = await setup(t, { pingEveryMs: 60_000, firstDelayMs: 50 });
  const token = randomUUID();
  const server = await httpServer(t, token);
  const { connection } = await mcp.create({
    kind: "url",
    params: { url: server.url },
    secrets: { token },
    name: "Restarting",
  });
  await connected(connection);
  const { call } = await consumerOf(connection);
  assert.deepEqual(await call.call({ name: "ping", arguments: { n: 1 } }), { output: "pong 1" });
  const madeAgain = (n: number) =>
    until(
      async () =>
        (await call.call({ name: "ping", arguments: { n } }).catch(() => undefined))?.output ===
        `pong ${n}`,
      5_000,
    );
  // Started again with no session yet: it says it isn't initialized.
  await server.restart();
  await assert.rejects(call.call({ name: "ping", arguments: { n: 2 } }), refused("not_connected"));
  await madeAgain(3);
  // Started again, and another client's session begun first: it says 404.
  await server.restart();
  const { connection: other } = await mcp.create({
    kind: "url",
    params: { url: server.url },
    secrets: { token },
    name: "Another",
  });
  await connected(other);
  await assert.rejects(call.call({ name: "ping", arguments: { n: 4 } }), refused("not_connected"));
  await madeAgain(5);
});

test("a url connection sends its token, and is seen to go when its server dies", async (t) => {
  const { mcp, consumerOf, connected } = await setup(t, { pingEveryMs: 100, firstDelayMs: 200 });
  const token = randomUUID();
  const server = await httpServer(t, token);
  const { connection, target } = await mcp.create({
    kind: "url",
    params: { url: `${server.url}?key=abc` },
    secrets: { token },
    name: "Remote",
  });
  assert.equal(target, server.url, "the query isn't shown");
  await connected(connection);
  const { call, heard } = await consumerOf(connection);
  assert.deepEqual(await call.call({ name: "ping", arguments: { n: 1 } }), { output: "pong 1" });

  // Nothing tells a url connection its server has gone: it asks, and notices.
  server.stop();
  await until(() => heard.changed === 1);
  await until(async () => (await mcp.status({ connection })).state === "down");
  await assert.rejects(call.list({}), refused("not_connected"));
  const { detail } = await mcp.status({ connection });
  assert.ok(detail && !detail.includes("key=abc"), detail);

  // The wrong token never connects.
  const { connection: wrong } = await mcp.create({
    kind: "url",
    params: { url: (await httpServer(t, token)).url },
    secrets: { token: "not-the-token" },
    name: "Wrong",
  });
  await until(async () => (await mcp.status({ connection: wrong })).state === "down");
  const refusedBy = await mcp.status({ connection: wrong });
  assert.doesNotMatch(refusedBy.detail ?? "", /ended/, "it says why, not just that it ended");
  assert.equal(heard.changed, 1, "a connection that never came up changes nothing");
});

test("a connection down for its server being gone is tried again at once when told, and is told from one its server refuses", async (t) => {
  const quiet = { info() {}, warn() {}, error() {} };
  const server = await httpServer(t, "the-token");
  // A wait far longer than the test: only being told makes it try again in time.
  const timing = { firstDelayMs: 60_000, pingEveryMs: 100 };
  const connection = new Connection(
    { kind: "url", url: server.url },
    { token: "the-token" },
    quiet,
    timing,
  );
  t.after(() => connection.end());
  connection.run();
  await until(() => connection.status().state === "connected");
  assert.equal(connection.unreached, false);
  // Its server goes: down, for not reaching it.
  server.stop();
  await until(() => connection.status().state === "down");
  assert.equal(connection.unreached, true);
  // Back, it is waiting a minute; told, it tries now.
  await server.listenAgain();
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.equal(connection.status().state, "down", "it waits until it is told");
  connection.retry();
  await until(() => connection.status().state === "connected", 5000);
  assert.equal(connection.unreached, false);
  // One its server refuses is down in the server's words, and isn't taken for one gone.
  const other = await httpServer(t, "another-token");
  const refused = new Connection(
    { kind: "url", url: other.url },
    { token: "the-token" },
    quiet,
    timing,
  );
  t.after(() => refused.end());
  refused.run();
  await until(() => refused.status().state === "down");
  assert.equal(refused.unreached, false);
});

test("a connection told to try again waits the first wait again after a try that fails, and finds its server where it is now", async (t) => {
  const quiet = { info() {}, warn() {}, error() {} };
  const server = await httpServer(t, "the-token");
  // Where its server is: a test moves it.
  const at = server.url;
  const connection = new Connection(
    { kind: "url", url: at },
    { token: "the-token" },
    quiet,
    { firstDelayMs: 200, pingEveryMs: 100 },
    [],
    undefined,
    () => at,
  );
  t.after(() => connection.end());
  connection.run();
  await until(() => connection.status().state === "connected");
  // Gone for long enough that its wait has grown to 6.4 s: 0.2, 0.4, 0.8, 1.6, 3.2, then 6.4, from
  // 6.2 s to 12.6 s; told at 9 s, in the middle of it.
  server.stop();
  await new Promise((resolve) => setTimeout(resolve, 9000));
  // Told while its server is still gone, the try fails, and its next wait is the first again,
  // 0.2 s; not twice the last, 12.8 s, which would put its next try past the 8 s waited for here.
  connection.retry();
  await new Promise((resolve) => setTimeout(resolve, 100));
  await server.listenAgain();
  await until(() => connection.status().state === "connected", 8000);
});

test("a connection still taken for connected, whose server moved, finds it where it is now when told, and one with nowhere to go sends nothing", async (t) => {
  const quiet = { info() {}, warn() {}, error() {} };
  const server = await httpServer(t, "the-token");
  let at: string | undefined = server.url;
  // Its own ping is a minute away: only being told can find its server gone.
  const connection = new Connection(
    { kind: "url", url: server.url },
    { token: "the-token" },
    quiet,
    { firstDelayMs: 60_000, pingEveryMs: 60_000 },
    [],
    undefined,
    () => at,
  );
  t.after(() => connection.end());
  const states: string[] = [];
  connection.onState(() => states.push(connection.status().state));
  connection.run();
  await until(() => connection.status().state === "connected");
  // Its server moves, as a service started again on another port does.
  const moved = await httpServer(t, "the-token");
  at = moved.url;
  server.stop();
  states.length = 0;
  assert.equal(connection.status().state, "connected", "nothing has noticed yet");
  connection.retry();
  // Asked, its server is gone; tried again at once, it is where it is now.
  await until(() => states.join(" ") === "down connected", 5000);
  // Gone, with nowhere it is now: nothing is tried, so its token goes to no other address.
  const asked: string[] = [];
  const listening = createServer((request, response) => {
    asked.push(String(request.headers.authorization));
    response.writeHead(500).end();
  });
  await new Promise<void>((resolve) => listening.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    listening.closeAllConnections();
    listening.close();
  });
  const nowhere = new Connection(
    { kind: "url", url: `http://127.0.0.1:${(listening.address() as AddressInfo).port}/mcp` },
    { token: "the-token" },
    quiet,
    { firstDelayMs: 50, pingEveryMs: 60_000 },
    [],
    undefined,
    () => undefined,
  );
  t.after(() => nowhere.end());
  nowhere.run();
  await until(() => nowhere.status().state === "down");
  assert.equal(nowhere.status().detail, "Its server isn't anywhere it can be reached now.");
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.deepEqual(asked, []);
});

test("a url connection a server refuses says the server's own words", async (t) => {
  const { mcp } = await setup(t, { firstDelayMs: 100 });
  // A server that answers every request with `body`, as a service does whose computer has stopped.
  const refusing = async (status: number, body: string) => {
    const server = createServer((_, response) => void response.writeHead(status).end(body));
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    t.after(() => {
      server.closeAllConnections();
      server.close();
    });
    const { connection } = await mcp.create({
      kind: "url",
      params: { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp` },
      secrets: {},
      name: "Refusing",
    });
    await until(async () => (await mcp.status({ connection })).state === "down");
    return (await mcp.status({ connection })).detail;
  };
  assert.equal(
    await refusing(409, JSON.stringify({ code: 409, message: "It has stopped." })),
    "It has stopped.",
  );
  // One whose words aren't JSON with a message is said as the transport says it, its words in it.
  assert.match((await refusing(503, "Busy now")) ?? "", /Busy now/);
});

test("a url connection to a server that can't be reached says so plainly, not in the transport's words", async (t) => {
  const { mcp } = await setup(t, { firstDelayMs: 100 });
  // An address where nothing listens: a port taken and let go again.
  const taken = createServer();
  await new Promise<void>((resolve) => taken.listen(0, "127.0.0.1", resolve));
  const { port } = taken.address() as AddressInfo;
  await new Promise<void>((resolve) => taken.close(() => resolve()));
  const { connection } = await mcp.create({
    kind: "url",
    params: { url: `http://127.0.0.1:${port}/mcp` },
    secrets: {},
    name: "Nowhere",
  });
  await until(async () => (await mcp.status({ connection })).state === "down");
  assert.equal((await mcp.status({ connection })).detail, "The server can't be reached.");
});

test("a secret reaches its server and the provider's file, and nothing that is read back", async (t) => {
  const { hub, person, mcp, dir, logged, connected } = await setup(t, { firstDelayMs: 100 });
  const secret = `secret-${randomUUID()}\nsecond-line-${randomUUID()}`;
  // Connected through a server that gets it as a variable, and one that prints it and dies.
  const { connection, target } = await mcp.create({
    kind: "command",
    params: command,
    secrets: { GIVEN: secret },
    name: "Holds it",
  });
  await connected(connection);
  const printing = await mcp.create({
    kind: "command",
    params: {
      command: process.execPath,
      args: ["-e", "console.error('it is', process.env.GIVEN); process.exit(1)"],
    },
    secrets: { GIVEN: secret },
    name: "Prints it",
  });
  await until(async () => (await mcp.status({ connection: printing.connection })).state === "down");
  await until(() => logged.some((line) => line.includes("it is")));

  const seen = JSON.stringify({
    target,
    printing,
    statuses: [
      await mcp.status({ connection }),
      await mcp.status({ connection: printing.connection }),
    ],
    actors: await person.slots.actors.call.list({}),
    audit: hub.state.audit(0, 100_000),
    logged,
  });
  for (const part of [secret, ...secret.split("\n")])
    assert.ok(!seen.includes(JSON.stringify(part).slice(1, -1)), "the secret was read back");
  assert.ok(logged.some((line) => line.includes("[hidden]")));
  const file = join(dir, "connections.json");
  assert.ok(
    readFileSync(file, "utf8").includes(JSON.stringify(secret)),
    "it is kept for the next start",
  );
  assert.equal(statSync(file).mode & 0o777, 0o600);
});

test("an unreadable file is set aside, and one bad entry doesn't stop the rest", async (t) => {
  const { mcp, dir, provider, start, connected } = await setup(t);
  const { connection } = await mcp.create({ kind: "command", params: command, name: "Fixture" });
  await connected(connection);
  await provider.current.close();
  const file = join(dir, "connections.json");
  const stored = JSON.parse(readFileSync(file, "utf8"));
  writeFileSync(file, JSON.stringify({ ...stored, act_bad: { credential: 1 } }));
  provider.current = await start();
  await until(() =>
    mcp.status({ connection }).then(
      (s) => s.state === "connected",
      () => false,
    ),
  );
  await provider.current.close();
  writeFileSync(file, "{ not json");
  provider.current = await start();
  await assert.rejects(mcp.status({ connection }), refused("unknown"));
  assert.ok(readdirSync(dir).some((name) => name.startsWith("connections.json.unreadable-")));
});

test("connections stay across a restart, kept privately; removing one closes its Actor", async (t) => {
  const { hub, person, mcp, dir, provider, start, consumerOf, connected } = await setup(t);
  const { connection } = await mcp.create({ kind: "command", params: command, name: "Fixture" });
  const { connection: other } = await mcp.create({
    kind: "command",
    params: command,
    name: "Other",
  });
  await connected(connection);
  assert.equal(statSync(dir).mode & 0o777, 0o700);
  assert.equal(statSync(join(dir, "connections.json")).mode & 0o777, 0o600);

  await provider.current.close();
  await until(() => !hub.connected(connection));
  // Closed while the provider was away: it isn't joined again, and is forgotten.
  await person.slots.actors.call.close({ actorId: other });
  provider.current = await start();
  await until(() => hub.connected(connection));
  const stored = JSON.parse(readFileSync(join(dir, "connections.json"), "utf8"));
  assert.deepEqual(Object.keys(stored), [connection]);
  await until(() =>
    mcp.status({ connection }).then(
      (s) => s.state === "connected",
      () => false,
    ),
  );
  await assert.rejects(mcp.status({ connection: other }), refused("unknown"));

  const { call } = await consumerOf(connection);
  const pid = Number((await call.call({ name: "pid", arguments: {} })).output);
  assert.ok(pid > 0);
  await mcp.remove({ connection });
  await until(() => {
    try {
      process.kill(pid, 0);
      return false;
    } catch {
      return true;
    }
  });
  assert.equal((await person.slots.actors.call.get({ actorId: connection })).state, "closed");
  await assert.rejects(mcp.status({ connection }), refused("unknown"));
  await assert.rejects(mcp.remove({ connection }), refused("unknown"));
  assert.deepEqual(JSON.parse(readFileSync(join(dir, "connections.json"), "utf8")), {});
});

test("its two kinds are capabilities too, any number to an agent: each unit's form as its arguments, the token and the environment secret", async (t) => {
  const { units, capabilitiesOf } = await setup(t);
  const capabilities = await capabilitiesOf();
  const offered = (await capabilities.capabilities({})).capabilities;
  const forms = (await units.units({})).units;
  assert.deepEqual(
    offered.map(({ id, title, description, many }) => ({ id, title, description, many })),
    forms.map(({ id, title, description }) => ({ id, title, description, many: true })),
  );
  for (const [at, capability] of offered.entries()) {
    const properties = capability.arguments.properties as Record<string, Record<string, unknown>>;
    // The unit's fields, by title, the environment's lines named as what they are.
    assert.deepEqual(
      Object.values(properties).map((one) => one.title),
      forms[at]?.form.map((field) => field.title),
    );
    assert.equal(capability.arguments.additionalProperties, false);
  }
  const [url, command] = offered.map(
    (one) => one.arguments as unknown as { properties: Record<string, Record<string, unknown>> },
  );
  assert.equal(url?.properties.token?.secret, true);
  assert.equal(command?.properties.environment?.secret, true);
  assert.deepEqual(
    offered.map((one) => one.arguments.required),
    [
      ["url", "slot"],
      ["command", "slot"],
    ],
  );
  await assert.rejects(
    capabilities.skill({ capability: "url", name: "x", path: "SKILL.md" }),
    refused("unknown"),
  );
});

test("two servers mounted on one agent are each its own connection at its slot, said mounted once up and down with why; one unmounted closes its Actor, and its secret goes with it", async (t) => {
  const { hub, person, dir, consumerOf, capabilitiesOf, provider, start } = await setup(t, {
    pingEveryMs: 100,
    firstDelayMs: 200,
  });
  const capabilities = await capabilitiesOf();
  const agent = hub.state.createActor(PERSON, { name: "Ada" }).actorId;
  const other = hub.state.createActor(PERSON, { name: "Bea" }).actorId;
  const token = randomUUID();
  const server = await httpServer(t, token);
  const local = await capabilities.mount({
    agent,
    capability: "command",
    arguments: { ...command, environment: "AGENTORG_TEST_GIVEN=given", slot: "local" },
  });
  const remote = await capabilities.mount({
    agent,
    capability: "url",
    arguments: { url: server.url, token, slot: "remote" },
  });
  assert.ok("mounted" in local && "mounted" in remote, JSON.stringify([local, remote]));
  assert.notEqual(local.mounted, remote.mounted);
  assert.deepEqual(local.made, {
    connections: [
      { slot: "local", connection: local.mounted, target: `${process.execPath} ${fixture}` },
    ],
  });
  assert.deepEqual(
    remote.made?.connections?.map(({ slot, target }) => [slot, target]),
    [["remote", server.url]],
  );
  // Named as its agent is, as a unit's connection is.
  assert.equal(
    (await person.slots.actors.call.get({ actorId: local.mounted })).name,
    "Ada: A local server this machine starts",
  );
  const stateOf = (mounted: string) => capabilities.status({ agent, mounted });
  await until(async () => (await stateOf(local.mounted)).state === "mounted");
  await until(async () => (await stateOf(remote.mounted)).state === "mounted");
  // Each runs: the local one has its environment, the remote one its token.
  const { call } = await consumerOf(local.mounted);
  assert.deepEqual(await call.call({ name: "env", arguments: { name: "AGENTORG_TEST_GIVEN" } }), {
    output: "given",
  });
  const { call: far } = await consumerOf(remote.mounted);
  assert.deepEqual(await far.call({ name: "ping", arguments: { n: 1 } }), { output: "pong 1" });
  // Kept privately with the agent, so it comes back after a restart; nothing read back says it.
  const kept = JSON.parse(readFileSync(join(dir, "connections.json"), "utf8"));
  assert.equal(kept[remote.mounted].agent, agent);
  assert.equal(kept[remote.mounted].secrets.token, token);
  await provider.current.close();
  provider.current = await start();
  const again = await capabilitiesOf();
  await until(async () =>
    again.status({ agent, mounted: remote.mounted }).then(
      (one) => one.state === "mounted",
      () => false,
    ),
  );
  // Its server gone, it is down, with why.
  server.stop();
  await until(
    async () => (await again.status({ agent, mounted: remote.mounted })).state === "down",
  );
  assert.ok((await again.status({ agent, mounted: remote.mounted })).detail);
  // Another agent's are refused it, as one it doesn't have is.
  await assert.rejects(again.status({ agent: other, mounted: local.mounted }), refused("unknown"));
  await assert.rejects(again.unmount({ agent: other, mounted: local.mounted }), refused("unknown"));
  await again.unmount({ agent, mounted: local.mounted });
  assert.equal((await person.slots.actors.call.get({ actorId: local.mounted })).state, "closed");
  await assert.rejects(again.status({ agent, mounted: local.mounted }), refused("unknown"));
  assert.deepEqual(Object.keys(JSON.parse(readFileSync(join(dir, "connections.json"), "utf8"))), [
    remote.mounted,
  ]);
});

test("a mount whose arguments don't fit its kind says why and makes nothing; a capability it doesn't make is refused", async (t) => {
  const { hub, dir, capabilitiesOf } = await setup(t);
  const capabilities = await capabilitiesOf();
  const agent = hub.state.createActor(PERSON, { name: "Ada" }).actorId;
  assert.deepEqual(await capabilities.mount({ agent, capability: "command", arguments: command }), {
    problems: [{ path: "/slot", message: "Name must be given." }],
  });
  const wrong = await capabilities.mount({
    agent,
    capability: "url",
    arguments: { url: "ftp://example.com", slot: "far" },
  });
  assert.ok("problems" in wrong && wrong.problems[0]?.message.startsWith("url:"));
  await assert.rejects(
    capabilities.mount({ agent, capability: "github", arguments: {} }),
    refused("unknown"),
  );
  assert.deepEqual(
    readdirSync(dir).filter((one) => one.startsWith("connections")),
    [],
  );
});
