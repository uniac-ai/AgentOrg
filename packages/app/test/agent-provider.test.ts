// Coordinator and independently connected executors against a real Hub and a stand-in model.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { programKit, startPlacement } from "@agentorg/coordinator";
import { Hub, listen, PERSON } from "@agentorg/hub";
import {
  agentControl,
  type CapabilityDefinition,
  capabilityProvider,
  chat,
  hubActors,
  hubExports,
  hubGrants,
  kv,
  llmSession,
  type SettingsRoot,
  tools,
} from "@agentorg/interfaces";
import { Refused } from "@agentorg/sdk";
import { connect } from "@agentorg/sdk/client";
import { summary } from "@agentorg/summary";
import { asAsked, followsSend, named, sendOf } from "assistant/as-asked";
import { ASSISTANT, ASSISTANT_PLUGINS, startEngine } from "assistant/engine";
import type { AgentPlugin } from "assistant/plugins";
import { startExecutor } from "assistant/provider";
import { saying } from "assistant/saying";
import type { Context } from "cordis";
import type { z } from "zod";

type Root = z.input<typeof SettingsRoot>;

type Request = {
  requestId: string;
  model?: string;
  instructions: string;
  input: { type: string; content?: string }[];
  tools?: { name: string }[];
};
/**
 * A plugin's context with the agent's model, which the provider's connector gives it as `model`.
 * Its own type is declared inside assistant, so here it is said as far as a test asks it.
 */
type ModelContext = Context & {
  model: { respond(asked: never, options: { signal: AbortSignal }): Promise<unknown> };
};

const refused = (code: string) => (error: unknown) =>
  error instanceof Refused && error.code === code;
async function until(condition: () => boolean | Promise<boolean>, what: string) {
  for (let i = 0; i < 2000; i++) {
    if (await condition()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.fail(`timed out waiting for ${what}`);
}
/** The worker's reply, sent to the newest message. */
const say = (content: string) => [sendOf(content)];
/** What management gives an agent of the Assistant template: its words, and no skill. */
const fresh = (text = "You are an assistant in AgentOrg."): Root[] => [
  { mounted: "instructions", capability: "instructions", arguments: { text } },
  { mounted: "skills", capability: "skills", arguments: { skills: [] } },
];

/** `plugins` are those the provider carries. */
async function setup(
  t: test.TestContext,
  plugins: AgentPlugin[] = [],
  offers: z.infer<typeof CapabilityDefinition>[] = [],
) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "agentorg-agents-")));
  const home = join(root, "home");
  const dir = join(root, "coordinator");
  mkdirSync(dir);
  const hub = Hub.open(home);
  const server = await listen(hub);
  const hubUrl = server.url;
  const leaving: (() => void | Promise<void>)[] = [];
  t.after(async () => {
    for (const leave of leaving.reverse()) await leave();
    await server.close();
    hub.close();
    rmSync(root, { recursive: true, force: true });
  });
  const person = await connect({
    hubUrl,
    actorId: PERSON,
    credential: readFileSync(join(home, "person-credential"), "utf8").trim(),
    slots: { actors: hubActors, grants: hubGrants, exports: hubExports },
    declare: false,
  });
  leaving.push(() => person.close());
  const join_ = async <T extends { close(): void }>(client: Promise<T>) => {
    const joined = await client;
    leaving.push(() => joined.close());
    return joined;
  };

  // The stand-in model: answers from a script, or waits for a gate.
  const requests: Request[] = [];
  const cancelled: string[] = [];
  const replies: unknown[][] = [];
  const gates: Promise<void>[] = [];
  const modelActor = hub.state.createActor(PERSON, { name: "Stand-in model" });
  const model = await join_(
    connect({
      hubUrl,
      actorId: modelActor.actorId,
      credential: modelActor.credential as string,
      exports: { session: llmSession },
    }),
  );
  model.exports.session.implement({
    models: async () => ({
      models: [
        { id: "gpt-a", name: "A" },
        { id: "gpt-b", name: "B" },
      ],
    }),
    respond: async (request) => {
      // A message heard apart while a call runs asks for no stop; `requests` are the agent's own.
      if (request.tools?.some((tool) => tool.name === "route")) return { output: [] };
      // One that only follows what was sent is answered with nothing, and is not among `requests`.
      if (followsSend(request.input as never)) return { output: [] };
      requests.push(asAsked(request) as Request);
      await gates.shift();
      return {
        output: named((replies.shift() ?? say("ok")) as never, request.input as never) as never,
      };
    },
    cancel: async ({ requestId }) => {
      cancelled.push(requestId);
      return {};
    },
  });

  const kit = programKit(
    {
      call: async (slot, method, input) => {
        assert.equal(slot, "actors");
        assert.equal(method, "create");
        return person.slots.actors.call.create(input as never);
      },
    },
    { root: dir, hubUrl, log: () => {} },
  );
  const control = await startPlacement(kit, hub);
  const made = { actorId: control.id };
  const makeWorker = () =>
    hub.state.createActor(PERSON, {
      name: "Executor",
      bindings: [{ slot: "model", provider: modelActor.actorId, export: "session" }],
    });
  const worker = makeWorker();
  const start = async (
    machine = worker,
    register = true,
    available = offers,
    engine = startEngine,
  ) => {
    const handle = await startExecutor({
      hubUrl,
      ...machine,
      plugins: [...ASSISTANT_PLUGINS, ...plugins],
      offers: available,
      mounted: [summary()],
      engine,
      creatable:
        machine === worker
          ? ASSISTANT
          : { ...ASSISTANT, instructions: "Different machine defaults" },
    });
    try {
      if (register) await control.register(machine.actorId);
      return handle;
    } catch (error) {
      await handle.close();
      throw error;
    }
  };
  const running = { current: await start() };
  leaving.push(() => running.current.close());
  leaving.push(async () => {
    for (const close of kit.closers) await close();
  });
  async function second(engine = startEngine) {
    const machine = makeWorker();
    const next = await start(machine, true, offers, engine);
    leaving.push(() => next.close());
    return machine.actorId;
  }
  const asks = hub.state.createActor(PERSON, {
    name: "Asks",
    bindings: [
      { slot: "agents", provider: made.actorId, export: "provider" },
      { slot: "capabilities", provider: made.actorId, export: "capabilities" },
    ],
  });
  const caller = await join_(
    connect({
      hubUrl,
      actorId: asks.actorId,
      credential: asks.credential as string,
      slots: { agents: agentControl, capabilities: capabilityProvider, chat },
    }),
  );
  await until(
    () => caller.slots.agents.bound && caller.slots.capabilities.bound,
    "the caller's bindings",
  );
  const agents = caller.slots.agents.call;
  /** Give the provider what is mounted on `agent`, as management does, once it can be reached. */
  const give = (agent: string, mounted: Root[] = fresh()) =>
    until(
      () =>
        agents.mounted({ agent, mounted }).then(
          () => true,
          () => false,
        ),
      "the list to be given",
    );

  /** Make an Assistant, give it its list as management does, and connect the caller to its chat. */
  const create = async (name = "Scout", configure = true) => {
    const answer = await agents.allocate({ creatable: "assistant", name, answers: {} });
    if (configure) await give(answer.agent);
    hub.state.bind(PERSON, {
      consumer: asks.actorId,
      slot: "chat",
      provider: answer.agent,
      export: answer.chat,
    });
    await until(() => caller.slots.chat.bound, "the chat binding");
    return answer;
  };
  const talk = caller.slots.chat.call;
  /** Who the caller's one conversation with the agent is with, once a message has begun it. */
  const one = async () => (await talk.list({})).conversations[0]?.with;
  const turn = async (text: string) => {
    const from = requests.length;
    await talk.send({ text });
    await until(
      async () => requests.length > from && (await talk.state({})).state === "idle",
      "the turn to end",
    );
    return requests[from] as Request;
  };
  const texts = async () => (await talk.history({})).messages.map((m) => `${m.role}: ${m.text}`);
  /** How an agent stands, as most of these tests compare it: its state and why, not what it holds. */
  const standing = async (input: { agent: string }) => {
    const { mounted: _, ...rest } = await agents.status(input);
    return rest;
  };
  const restart = async () => {
    await running.current.close();
    running.current = await start();
  };
  return {
    standing,
    control,
    second,
    worker,
    capabilities: caller.slots.capabilities.call,
    hub,
    hubUrl,
    dir,
    person,
    join_,
    agents,
    give,
    create,
    talk,
    one,
    turn,
    texts,
    restart,
    async reconnect(available = offers) {
      await running.current.close();
      running.current = await start(worker, false, available);
    },
    requests,
    replies,
    gates,
    cancelled,
    caller,
    callerId: asks.actorId,
    made,
    modelActor,
  };
}

test("it offers Assistant, and refuses what it doesn't have", async (t) => {
  const s = await setup(t);
  const { creatables } = await s.agents.creatable({});
  assert.deepEqual(
    creatables.map((one) => [one.id, one.title, one.asks]),
    [["assistant", "Assistant", []]],
  );
  await assert.rejects(
    s.agents.allocate({ creatable: "other", name: "X", answers: {} }),
    refused("unknown"),
  );
  for (const call of [s.agents.status, s.agents.start, s.agents.stop, s.agents.retire])
    await assert.rejects(call({ agent: "act_nobody" }), refused("unknown"));
});

test("an Assistant is made running, bound to the model, with no store and nothing of its own to call", async (t) => {
  const s = await setup(t);
  const { agent, chat: chatName } = await s.create();
  assert.equal(chatName, "chat");
  assert.deepEqual(await s.standing({ agent }), { state: "running" });
  // Only the coordinator binds the agent to its model.
  assert.deepEqual(
    s.hub.state
      .bindings(agent)
      .filter((b) => b.consumer === agent)
      .map((b) => [b.slot, b.provider, b.export]),
    [["model", s.modelActor.actorId, "session"]],
  );
  assert.deepEqual(
    (["model", "settings", "store", "actors"] as const).map(
      (slot) => s.hub.state.declaration(agent, "slot", slot) !== undefined,
    ),
    [true, false, false, false],
  );
  const request = await s.turn("hello");
  assert.deepEqual(request.tools, []);
  assert.equal(request.instructions, "You are an assistant in AgentOrg.");
  assert.deepEqual(await s.texts(), ["user: hello", "assistant: ok"]);
});

test("stop and start keep the transcript, the model and the bindings", async (t) => {
  const s = await setup(t);
  const { agent } = await s.create();
  s.replies.push(say("first reply"));
  await s.turn("first");
  await s.agents.setModel({ agent, model: "gpt-b" });

  const chat = (await s.one()) as string;
  await s.agents.stop({ agent });
  assert.deepEqual(await s.standing({ agent }), { state: "stopped" });
  // It stays on its channel, so what was said can still be read.
  assert.equal(s.hub.connected(agent), true);
  assert.deepEqual(
    (await s.talk.list({})).conversations.map((one) => one.with),
    [chat],
  );
  assert.equal((await s.talk.history({})).messages.length, 2);
  // It takes no message.
  const stopped = { code: "busy", message: /It is stopped/ };
  await assert.rejects(s.talk.send({ text: "second" }), stopped);
  assert.equal(s.requests.length, 1);
  // Stopping again changes nothing.
  await s.agents.stop({ agent });

  await s.agents.start({ agent });
  assert.deepEqual(await s.standing({ agent }), { state: "running" });
  assert.deepEqual(await s.texts(), ["user: first", "assistant: first reply"]);
  assert.deepEqual(await s.agents.models({ agent }), {
    models: [
      { id: "gpt-a", name: "A" },
      { id: "gpt-b", name: "B" },
    ],
    current: "gpt-b",
  });
  await assert.rejects(s.agents.setModel({ agent, model: "gpt-z" }), { code: "unknown" });
  await assert.rejects(s.agents.models({ agent: "act_none" }), { code: "unknown" });
  const request = await s.turn("second");
  assert.equal(request.model, "gpt-b");
  // The caller here is an Actor, not the person: the model is told who it is.
  const from = `(from ${s.callerId}) `;
  assert.deepEqual(
    request.input.map((item) => item.content),
    [`${from}first`, "first reply", `${from}second`],
  );
  // Starting one already running changes nothing.
  await s.agents.start({ agent });
  assert.deepEqual(await s.standing({ agent }), { state: "running" });
});

test("stopping cuts a turn in progress, and what was said stays", async (t) => {
  const s = await setup(t);
  const { agent } = await s.create();
  let release = () => {};
  s.gates.push(
    new Promise<void>((resolve) => {
      release = resolve;
    }),
  );
  await s.talk.send({ text: "a long one" });
  await until(() => s.requests.length === 1, "the request");
  await s.agents.stop({ agent });
  assert.equal(s.cancelled.length, 1);
  release();
  await s.agents.start({ agent });
  assert.deepEqual(await s.texts(), ["user: a long one"]);
  assert.deepEqual(await s.talk.state({}), { state: "idle" });
});

test("a provider restart brings running agents back, and leaves stopped ones stopped", async (t) => {
  const s = await setup(t);
  const { agent: up } = await s.agents.allocate({
    creatable: "assistant",
    name: "Up",
    answers: {},
  });
  const { agent: down } = await s.create("Down");
  await s.turn("remember this");
  const chat = (await s.one()) as string;
  await s.agents.stop({ agent: down });

  await s.restart();
  await until(() => s.caller.slots.agents.bound, "the provider to be back");
  assert.deepEqual(await s.standing({ agent: up }), { state: "running" });
  assert.deepEqual(await s.standing({ agent: down }), { state: "stopped" });
  assert.equal(s.hub.connected(up), true);
  // The stopped one is back on its channel too, as it was left: read, and taking nothing.
  await until(() => s.caller.slots.chat.bound && s.hub.connected(down), "the stopped one");
  assert.deepEqual(
    (await s.talk.list({})).conversations.map((one) => one.with),
    [chat],
  );
  assert.deepEqual(
    (await s.talk.history({})).messages.map((m) => m.text),
    ["remember this", "ok"],
  );
  await assert.rejects(s.talk.send({ text: "more" }), { code: "busy" });
  await s.agents.start({ agent: down });
  assert.deepEqual(await s.texts(), ["user: remember this", "assistant: ok"]);
});

test("the coordinator restores the mounted tree for an interrupted turn", async (t) => {
  const s = await setup(t);
  const { agent } = await s.create();
  let release = () => {};
  s.gates.push(
    new Promise<void>((resolve) => {
      release = resolve;
    }),
  );
  await s.talk.send({ text: "a long one" });
  await until(() => s.requests.length === 1, "the request");
  await s.restart();
  release();
  // The coordinator restores the last mount tree before allowing work to resume.
  await until(() => s.caller.slots.agents.bound && s.hub.connected(agent), "the agent to be back");
  await until(() => s.requests.length === 2, "the turn to go on");
  assert.match(String(s.requests[1]?.input.at(-1)?.content), /cut off by a restart/);
  await until(async () => (await s.texts()).at(-1) === "assistant: ok", "its reply");
  // Its chat has the reply; the line that says it went on is its work's.
  assert.deepEqual(await s.texts(), ["user: a long one", "assistant: ok"]);
});

test("a message sent before the agent is given what is mounted on it waits for that, working, and goes on once it is; a stop ends the wait", async (t) => {
  const s = await setup(t);
  const { agent } = await s.create("Scout", false);
  // No mount tree has been supplied to the coordinator yet.
  await s.restart();
  await until(() => s.caller.slots.chat.bound && s.hub.connected(agent), "the agent to be back");
  await s.talk.send({ text: "hello" });
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(s.requests.length, 0);
  assert.deepEqual(await s.talk.state({}), { state: "working" });
  assert.equal((await s.talk.list({})).conversations[0]?.problem, undefined);
  assert.deepEqual(await s.standing({ agent }), { state: "running" });
  // Stopped while it waits, as any turn is: the agent is idle, and its message stays.
  await s.agents.stop({ agent });
  assert.deepEqual(await s.talk.state({}), { state: "idle" });
  assert.deepEqual(await s.standing({ agent }), { state: "stopped" });
  await s.agents.start({ agent });
  // Started again, still with no list, a message waits again, and goes on once it is given.
  await s.talk.send({ text: "and now?" });
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(s.requests.length, 0);
  await s.give(agent);
  await until(async () => (await s.texts()).at(-1) === "assistant: ok", "its reply");
  assert.deepEqual(await s.texts(), ["user: hello", "user: and now?", "assistant: ok"]);
  assert.equal(s.requests.length, 1);
});

test("a stopped agent whose connection ended is down until it is stopped or started again", async (t) => {
  const s = await setup(t);
  const { agent } = await s.create();
  await s.turn("hello");
  await s.agents.stop({ agent });
  s.hub.revoke(agent);
  await until(
    async () => (await s.agents.status({ agent })).state === "down",
    "the agent to be down",
  );
  // Revocation immediately denies access to the old channel.
  await assert.rejects(s.agents.models({ agent }), { code: "not_connected" });
  await s.agents.stop({ agent });
  assert.deepEqual(await s.standing({ agent }), { state: "stopped" });
  await until(() => s.caller.slots.chat.bound && s.hub.connected(agent), "the agent to be back");
  assert.equal((await s.talk.history({})).messages.length, 2);
  await assert.rejects(s.talk.send({ text: "more" }), { code: "busy" });
  await s.agents.start({ agent });
  assert.deepEqual(await s.standing({ agent }), { state: "running" });
  await s.turn("again");
  assert.equal((await s.talk.history({})).messages.length, 4);
});

/** What the Assistant template gave an agent before the looper's frame said it for every agent. */
const EARLIER = `You are an assistant in AgentOrg, working for the person who created you.
You act only through your tools, and your tools are exactly the connections the person gave you. If something needs a connection you don't have, say which.
Before you promise to do something, check that one of your tools does it. A connection you are given later shows up as new tools at your next turn; until then, don't say you can use it.
Keep replies short and plain.`;

test("what is mounted, the skill tools at settings and an exposed tools@1 reach the agent as they do any engine", async (t) => {
  const s = await setup(t);
  const { agent } = await s.create();
  const give = (instructions: string) =>
    s.give(agent, [
      ...fresh(instructions).slice(0, 1),
      {
        mounted: "skills",
        capability: "skills",
        arguments: { skills: [{ name: "review", description: "Review a change." }] },
      },
    ]);
  await give("You keep the docs.");
  const made = s.hub.state.createActor(PERSON, { name: "Management" });
  const management = await s.join_(
    connect({
      hubUrl: s.hubUrl,
      actorId: made.actorId,
      credential: made.credential as string,
      exports: { skillTools: tools, tools },
    }),
  );
  // What is mounted comes to its provider; the agent reads only its skills here.
  management.exports.skillTools.implement({
    list: async () => ({ tools: [{ name: "skill", inputSchema: { type: "object" } }] }),
    call: async () => ({ output: "# Review" }),
    stop: async () => ({}),
  });
  management.exports.tools.implement({
    list: async () => ({ tools: [{ name: "search", inputSchema: { type: "object" } }] }),
    call: async () => ({ output: "" }),
    stop: async () => ({}),
  });
  s.hub.state.expose(PERSON, {
    provider: made.actorId,
    export: "skillTools",
    to: agent,
    as: "settings",
  });
  s.hub.state.expose(PERSON, { provider: made.actorId, export: "tools", to: agent, as: "lookup" });
  await until(async () => {
    const request = await s.turn("anything new?");
    return request.tools?.length === 2 && request.instructions.startsWith("You keep the docs.");
  }, "the settings and tools to arrive");
  assert.deepEqual(
    s.requests.at(-1)?.tools?.map((tool) => tool.name),
    ["settings__skill", "lookup__search"],
  );
  // An agent made when the template said more keeps those words, and is told the template's now.
  await give(`${EARLIER}\n\nWhat you are for: docs.`);
  const request = await s.turn("and now?");
  assert.ok(
    request.instructions.startsWith("You are an assistant in AgentOrg.\n\nWhat you are for: docs."),
  );
});

/**
 * What management gives `agent`: its words as made, no skill, and each plugin `names` gives as its
 * executor's, with the arguments `settings` has for it; given now, and again with `changed`.
 */
async function mountedOf(
  s: Awaited<ReturnType<typeof setup>>,
  agent: string,
  names: () => string[],
  settings: Record<string, Record<string, string>> = {},
) {
  const changed = () =>
    s.give(agent, [
      ...fresh(),
      ...names().map((name) => ({
        mounted: name,
        capability: name,
        arguments: settings[name] ?? {},
        provider: s.made.actorId,
      })),
    ]);
  await changed();
  return { changed };
}
const offer = (id: string) => ({
  id,
  title: id === "notes" ? "Notes" : "Roomy",
  description: `The ${id} capability.`,
  arguments: { type: "object" as const, properties: {} },
});

const offered = (request: Request) => request.tools?.map((tool) => tool.name) ?? [];

test("an agent holds the plugins its list names, of those its provider carries: once it is given, and given again, with no restart", async (t) => {
  const said: string[] = [];
  const s = await setup(t, [saying("notes", said), saying("search", said)]);
  const { agent } = await s.create();
  let names = ["notes"];
  const management = await mountedOf(s, agent, () => names, { notes: { as: "mine" } });
  // Given, with no message sent: what its list names is loaded, with its settings, as it answers.
  assert.deepEqual(said, ["notes loaded as mine"]);
  // Given another, what stays named stays loaded, and a turn offers what it names.
  names = ["notes", "search"];
  await management.changed();
  assert.deepEqual(offered(await s.turn("hello")), ["notes__do", "search__do"]);
  assert.deepEqual(said, ["notes loaded as mine", "search loaded"]);
  // Given another, with no message sent, it unloads what is no longer named, and stays up.
  names = ["search"];
  await management.changed();
  assert.deepEqual(said, ["notes loaded as mine", "search loaded", "notes unloaded"]);
  assert.deepEqual(await s.standing({ agent }), { state: "running" });
  assert.deepEqual(offered(await s.turn("and now?")), ["search__do"]);
});

test("a plugin its list names that it can't hold, not carried or not loading, it runs without: it holds the others, says which and why while running, and holds it at a later turn once it can", async (t) => {
  const said: string[] = [];
  let room = false;
  const roomy: AgentPlugin = {
    name: "roomy",
    inject: ["tools"],
    apply(ctx: Context) {
      if (!room) throw new Error("No room");
      saying("roomy", said).apply(ctx, undefined);
    },
  };
  const s = await setup(t, [saying("notes", said), roomy], [offer("notes"), offer("roomy")]);
  const { agent } = await s.create();
  let names = ["notes"];
  const management = await mountedOf(s, agent, () => names);
  const running = (detail?: string) =>
    until(
      async () =>
        JSON.stringify(await s.standing({ agent })) ===
        JSON.stringify({ state: "running", ...(detail ? { detail } : {}) }),
      `the agent to be running${detail ? `: ${detail}` : ""}`,
    );
  await until(() => said.includes("notes loaded"), "the plugin its list names");
  // Given a list that names one its provider doesn't carry and one that doesn't load: it runs on
  // without both, keeps what it holds, and says each, with why.
  names = ["notes", "memory", "roomy"];
  await management.changed();
  const both =
    "It runs without memory: this provider doesn't carry it.\nIt runs without roomy: no room.";
  await running(both);
  assert.deepEqual(offered(await s.turn("hello")), ["notes__do"]);
  assert.deepEqual(said, ["notes loaded"]);
  // Once one can be held, the next turn holds it, and the status says only the other.
  room = true;
  assert.deepEqual(offered(await s.turn("and now?")), ["notes__do", "roomy__do"]);
  await running("It runs without memory: this provider doesn't carry it.");
  // No longer named, the status says nothing more.
  names = ["notes", "roomy"];
  await management.changed();
  await s.turn("again?");
  await running();
  assert.deepEqual(said, ["notes loaded", "roomy loaded"]);
  // Back after a restart and given its list again, naming one it can't hold now, it says so
  // before any turn.
  room = false;
  await s.restart();
  await management.changed();
  await running("It runs without roomy: no room.");
});

test("an agent that joins the Hub again unloads the plugins it held before, and holds what its last list names afresh", async (t) => {
  const said: string[] = [];
  const s = await setup(t, [saying("notes", said)], [offer("notes")]);
  const { agent } = await s.create();
  await mountedOf(s, agent, () => ["notes"]);
  await until(() => said.includes("notes loaded"), "the plugin its list names");
  s.hub.revoke(agent);
  await until(
    async () => (await s.agents.status({ agent })).state === "down",
    "the agent to be down",
  );
  // Loss of the agent channel ends the entire assignment, including its Cordis context.
  await until(() => said.length === 2, "the disconnected agent's plugin to unload");
  assert.deepEqual(said, ["notes loaded", "notes unloaded"]);
  await s.agents.start({ agent });
  await until(() => said.length === 3, "its plugins to be held afresh");
  assert.deepEqual(said, ["notes loaded", "notes unloaded", "notes loaded"]);
});

test("a lost agent channel drains its engine once before its Cordis plugins unload", async (t) => {
  const events: string[] = [];
  const s = await setup(t, [saying("notes", events)], [offer("notes")]);
  const { agent } = await s.create();
  let disconnect: (() => void) | undefined;
  const executor = await s.second((ctx, options) => {
    const engine = startEngine(ctx, options);
    // The SDK adds close to this context when it opens the channel.
    disconnect = () => {
      assert("close" in ctx && typeof ctx.close === "function");
      ctx.close();
    };
    return {
      ...engine,
      close: () => engine.close().then(() => void events.push("closed")),
      settled: () => engine.settled().then(() => void events.push("settled")),
    };
  });
  const placement = s.person.exposed().find((x) => x.slot === "placement");
  assert(placement?.call.move);
  await placement.call.move({ agent, executor });
  await mountedOf(s, agent, () => ["notes"]);
  await until(() => events.includes("notes loaded"), "the destination's plugin to load");
  s.gates.push(new Promise<void>((release) => t.after(() => release())));
  await s.talk.send({ text: "Wait for the model" });
  await until(() => s.requests.length === 1, "a pending turn");
  assert(disconnect);
  disconnect();
  await until(() => events.includes("notes unloaded"), "the plugin to unload");
  assert.deepEqual(events, ["notes loaded", "closed", "settled", "notes unloaded"]);
});

test("retirement and external closure immediately remove the agent record", async (t) => {
  const s = await setup(t);
  const { agent } = await s.create();
  await s.turn("hello");
  const folder = join(s.dir, "agents", agent);
  assert(!existsSync(folder));
  assert(s.control.data.agents().some((row) => row.agent === agent));
  await s.agents.retire({ agent });
  assert.equal(s.hub.state.actor(agent).state, "closed");
  assert.equal(existsSync(folder), false);
  assert(!s.control.data.agents().some((row) => row.agent === agent));
  await assert.rejects(s.agents.status({ agent }), refused("unknown"));

  const { agent: other } = await s.agents.allocate({
    creatable: "assistant",
    name: "Other",
    answers: {},
  });
  await s.person.slots.actors.call.close({ actorId: other });
  await assert.rejects(s.agents.status({ agent: other }), refused("unknown"));
  await assert.rejects(s.agents.start({ agent: other }));
  await s.restart();
  await until(() => s.caller.slots.agents.bound, "the provider to be back");
  await until(
    () =>
      s.agents.status({ agent: other }).then(
        () => false,
        (error: unknown) => refused("unknown")(error),
      ),
    "the agent to be forgotten",
  );
});

test("it offers the capabilities it carries, mounts one its agent's list names, and says in the agent's status what it holds", async (t) => {
  const said: string[] = [];
  let room = true;
  const roomy: AgentPlugin = {
    name: "roomy",
    inject: ["tools"],
    apply() {
      if (!room) throw new Error("No room.");
    },
  };
  const s = await setup(t, [saying("notes", said), roomy], [offer("notes"), offer("roomy")]);
  // Offered, by the names of the plugins it carries; one it doesn't carry can't be offered.
  assert.deepEqual(
    (await s.capabilities.capabilities({})).capabilities.map(({ id }) => id),
    ["notes", "roomy"],
  );
  const { agent } = await s.create();
  let names: string[] = [];
  const management = await mountedOf(s, agent, () => names);
  const mount = (capability: string) => s.capabilities.mount({ agent, capability, arguments: {} });
  // Not named by its list: management keeps what is mounted, and gives a list naming it first.
  await assert.rejects(mount("notes"), refused("state"));
  names = ["notes"];
  await management.changed();
  assert.deepEqual(await mount("notes"), { mounted: "notes" });
  assert.ok(said.includes("notes loaded"));
  const held = async () =>
    ((await s.agents.status({ agent })).mounted ?? []).map(({ name, state, parent }) => ({
      name,
      state,
      ...(parent ? { parent } : {}),
    }));
  // What every agent holds, then its instructions and skills, which its list names first.
  const bundled = [
    "agent",
    "store",
    "tools",
    "prompt",
    "connector",
    "model",
    "connections",
    "summary",
    "instructions",
    "skills",
  ].map((name) => ({ name, state: "mounted" }));
  assert.deepEqual(await held(), [...bundled, { name: "notes", state: "mounted" }]);
  // One that can't be mounted is said with why, and nothing is mounted.
  room = false;
  names = ["notes", "roomy"];
  await management.changed();
  assert.deepEqual(await mount("roomy"), { problems: [{ message: "No room." }] });
  assert.deepEqual((await s.agents.status({ agent })).mounted?.at(-1), {
    name: "roomy",
    title: "roomy",
    state: "failed",
    detail: "No room.",
  });
  // Unmounted once its list no longer names it; refused while it still does.
  await assert.rejects(s.capabilities.unmount({ agent, mounted: "notes" }), refused("state"));
  names = [];
  await management.changed();
  assert.deepEqual(await s.capabilities.unmount({ agent, mounted: "notes" }), {});
  assert.ok(said.includes("notes unloaded"));
  assert.deepEqual(await held(), bundled);
  // What it doesn't offer, and an agent it didn't make, are unknown to it.
  await assert.rejects(mount("search"), refused("unknown"));
  await assert.rejects(
    s.capabilities.mount({ agent: "act_none", capability: "notes", arguments: {} }),
    refused("unknown"),
  );
});

test("every agent it opens holds its summary, mounted, though no list names it: each agent it makes, and again as one joins after a restart", async (t) => {
  const s = await setup(t);
  const { agent } = await s.create();
  const { agent: other } = await s.agents.allocate({
    creatable: "assistant",
    name: "Other",
    answers: {},
  });
  const summaryOf = async (one: string) => {
    const found = (await s.agents.status({ agent: one })).mounted?.find(
      ({ name }) => name === "summary",
    );
    if (!found) return undefined;
    const { name, title, state, detail, parent } = found;
    return { name, title, state, ...(detail ? { detail } : {}), ...(parent ? { parent } : {}) };
  };
  const held = { name: "summary", title: "Summary", state: "mounted" };
  assert.deepEqual(await summaryOf(agent), held);
  assert.deepEqual(await summaryOf(other), held);
  await s.restart();
  await until(
    async () => (await summaryOf(agent).catch(() => undefined))?.state === "mounted",
    "the agent to be back, holding its summary",
  );
  assert.deepEqual(await summaryOf(agent), held);
});

test("a coordinator-owned agent retains its summary across executor restarts", async (t) => {
  const s = await setup(t);
  const { agent } = await s.create();
  await s.restart();
  const held = (await s.agents.status({ agent })).mounted?.find(({ name }) => name === "summary");
  assert.equal(held?.state, "mounted");
  // Three long messages, then a request the model refuses for its length: a summary is due, and
  // the model is asked to write it.
  for (const i of [1, 2, 3]) await s.turn(`${i}${"x".repeat(60_000)}`);
  const refusal = Promise.reject(
    new Refused("context_length", "The request is longer than the model takes."),
  );
  refusal.catch(() => {});
  s.gates.push(refusal);
  s.replies.push([{ type: "message", role: "assistant", content: "## Goal\n- Earlier summary." }]);
  const from = s.requests.length;
  await s.talk.send({ text: "Sum it up." });
  await until(
    async () => s.requests.length >= from + 3 && (await s.talk.state({})).state === "idle",
    "the turn to end",
  );
  const [, summary, after] = s.requests.slice(from);
  assert.match(String(summary?.instructions), /^You are a context summarization assistant\./);
  assert.ok(
    after?.input.some(
      ({ content }) =>
        typeof content === "string" &&
        content.startsWith(
          "The conversation history before this point was compacted into the following summary:\n\n<summary>\n## Goal\n- Earlier summary.",
        ),
    ),
  );
  assert.equal((await s.texts()).at(-1), "assistant: ok");
});

test("a capability asks the agent's model with its own words, under the agent's model choice, and its question ends when it goes or the agent stops", async (t) => {
  type Ask = (asked: { instructions: string; input: object[] }) => Promise<unknown>;
  const asking: Ask[] = [];
  const asker: AgentPlugin = {
    name: "asker",
    inject: ["model", "capabilities"],
    apply(ctx: ModelContext) {
      const { signal } = ctx.capabilities;
      asking.push((asked) => ctx.model.respond(asked as never, { signal }));
    },
  };
  const s = await setup(t, [asker]);
  const { agent } = await s.create();
  let names = ["asker"];
  const management = await mountedOf(s, agent, () => names);
  await until(() => asking.length > 0, "the asker to be held");
  await s.agents.setModel({ agent, model: "gpt-b" });
  const question = {
    instructions: "Sum it up.",
    input: [{ type: "message", role: "user", content: "One, two." }],
  };
  // Its own words only: no frame, no section, no function; the model chosen for the agent.
  const from = s.requests.length;
  await asking.at(-1)?.(question);
  const asked = s.requests[from] as Request & { requestId: string; model?: string };
  assert.equal(asked.instructions, "Sum it up.");
  assert.equal(asked.tools, undefined);
  assert.equal(asked.model, "gpt-b");
  assert.match(asked.requestId, /^capability-/);
  // The agent stopped: its question out now is cancelled.
  s.gates.push(new Promise(() => {}));
  // Never answered: what it rejects with as the test ends is nothing to it.
  void asking
    .at(-1)?.(question)
    .catch(() => {});
  await until(() => s.requests.length > from + 1, "the second question");
  const second = (s.requests.at(-1) as { requestId: string }).requestId;
  await s.agents.stop({ agent });
  await until(() => s.cancelled.includes(second), "the question to be cancelled");
  // Started again, the same asker is held: a stop unmounts nothing. Taken off, its question out
  // now is cancelled with it.
  await s.agents.start({ agent });
  assert.equal(asking.length, 1);
  s.gates.push(new Promise(() => {}));
  // Never answered: what it rejects with as the test ends is nothing to it.
  void asking
    .at(-1)?.(question)
    .catch(() => {});
  await until(() => s.requests.length > from + 2, "the third question");
  const third = (s.requests.at(-1) as { requestId: string }).requestId;
  names = [];
  await management.changed();
  await until(() => s.cancelled.includes(third), "the question to be cancelled with its asker");
});

test("a capability's pass is told whose conversation a request is for, and what it adds is sent, its input at each request, never kept", async (t) => {
  // The note goes first: the stand-in model ends a turn by what its input ends with.
  const whose: AgentPlugin = {
    name: "whose",
    inject: ["context"],
    apply(ctx: Context) {
      ctx.context.pass((request) => {
        if (!request.loop) return;
        request.instructions.push({
          owner: "plugin:whose/with",
          text: `This conversation is with ${request.loop.with}.`,
        });
        request.input.unshift({ type: "message", role: "assistant", content: "(a note)" });
      });
    },
  };
  const s = await setup(t, [whose]);
  const { agent } = await s.create();
  await mountedOf(s, agent, () => ["whose"]);
  await until(
    async () =>
      ((await s.agents.status({ agent })).mounted ?? []).some(({ name }) => name === "whose"),
    "the capability to be held",
  );
  const first = await s.turn("hello");
  assert.match(
    String(first.instructions),
    new RegExp(`This conversation is with ${s.callerId}\\.`),
  );
  const notes = (request: Request) =>
    (request.input as { content?: unknown }[]).filter(({ content }) => content === "(a note)");
  assert.equal(notes(first).length, 1);
  assert.equal((first.input[0] as { content?: unknown }).content, "(a note)");
  // The next turn reads the record, which never kept the note: it is sent once, first.
  const second = await s.turn("and again");
  assert.equal(notes(second).length, 1);
  assert.equal((second.input[0] as { content?: unknown }).content, "(a note)");
});

test("move a single stopped agent, its dialog, model and plugin state without copying files", async (t) => {
  const counts: number[] = [];
  const counter: AgentPlugin = {
    name: "counter",
    inject: ["store"],
    async apply(context: Context) {
      const next = Number((await context.store.get({ key: "count" })).value ?? 0);
      await context.store.set({ key: "count", value: next + 1 });
      counts.push(next);
    },
  };
  const s = await setup(t, [counter], [offer("counter")]);
  const { agent } = await s.create();
  await mountedOf(s, agent, () => ["counter"]);
  await s.agents.setModel({ agent, model: "gpt-b" });
  await s.turn("remember me");
  await s.agents.stop({ agent });
  const { agent: other } = await s.agents.allocate({
    creatable: "assistant",
    name: "Second",
    answers: {},
  });
  const prior = s.control.data.agents().find((a) => a.agent === agent)?.scope;
  assert(prior);
  const second = await s.second();
  const placement = s.person.exposed().find((x) => x.slot === "placement");
  assert(placement?.call.move && placement.call.register && placement.call.detach);
  await placement.call.move({ agent, executor: second });
  await until(() => counts.length === 2, "the second counter to load");
  assert.deepEqual(counts, [0, 1]);
  assert.equal(
    s.control.data.agents().find((a) => a.agent === agent)?.instructions,
    ASSISTANT.instructions,
  );
  assert.equal(s.hub.state.actor(prior).state, "closed");
  assert(!s.hub.connected(prior));
  assert.equal(s.control.data.agents().find((a) => a.agent === other)?.executor, s.worker.actorId);
  assert.equal(s.control.data.agents().find((a) => a.agent === agent)?.executor, second);
  assert.equal((await s.agents.models({ agent })).current, "gpt-b");
  assert.equal((await s.agents.status({ agent })).state, "stopped");
  assert.deepEqual(await s.texts(), ["user: remember me", "assistant: ok"]);
  assert.deepEqual(s.control.data.read(agent, "plugin/counter/count"), { value: 2 });
  assert.deepEqual(s.control.data.read(other, "plugin/counter/count"), {});
  await placement.call.move({ agent, executor: second });
  assert.deepEqual(counts, [0, 1]);
  await s.agents.start({ agent });
  await s.turn("keep going");
  assert.equal((await s.texts()).length, 4);
  await s.agents.retire({ agent });
  assert.deepEqual(s.control.data.read(agent, "plugin/counter/count"), {});
  assert.equal((await s.agents.status({ agent: other })).state, "running");
});

test("a failed assignment after drain leaves the agent recoverable and its sibling running", async (t) => {
  const s = await setup(t);
  const { data } = s.control;
  const saved = (id: string) => data.agents().find((r) => r.agent === id);
  const { agent: other } = await s.agents.allocate({
    name: "Other",
    creatable: "assistant",
    answers: {},
  });
  const sibling = saved(other);
  assert(sibling?.scope);
  const assigned = t.mock.method(data, "assign");
  const { agent } = await s.create();
  await s.turn("keep this");
  await s.agents.stop({ agent });
  const source = saved(agent)?.scope;
  assert(source);
  let failed: string | undefined;
  const destination = await s.second(() => {
    // Discovery succeeded and the destination opened its store before the engine failed.
    failed = saved(agent)?.scope;
    throw new Refused("unavailable", "The destination failed to start.");
  });
  const placement = s.person.exposed().find((x) => x.slot === "placement");
  assert(placement?.call.move);
  await assert.rejects(
    placement.call.move({ agent, executor: destination }),
    refused("unavailable"),
  );
  assert(failed && failed !== source);
  for (const scope of [source, failed]) {
    assert.equal(s.hub.state.actor(scope).state, "closed");
    assert(!s.hub.connected(scope));
  }
  assert(!s.hub.connected(agent));
  assert.equal(saved(agent)?.scope, undefined);
  assert.equal((await s.standing({ agent })).state, "down");
  assert.deepEqual(saved(other), sibling);
  assert(s.hub.connected(sibling.scope));

  const stale = assigned.mock.calls.map((call) => call.result);
  assert.equal(stale.length, 2);
  const rejectLateWrites = async () => {
    for (const handle of stale) {
      assert(handle);
      await assert.rejects(handle.set({ key: "late", value: true }), /expired/);
    }
    assert.deepEqual(data.read(agent, "late"), {});
  };
  await rejectLateWrites();
  const replacement = await s.second();
  await placement.call.move({ agent, executor: replacement });
  const fresh = saved(agent)?.scope;
  assert(fresh && fresh !== source && fresh !== failed);
  await rejectLateWrites();
  assert.equal((await s.standing({ agent })).state, "stopped");
  assert.deepEqual(await s.texts(), ["user: keep this", "assistant: ok"]);
  await s.agents.start({ agent });
  await s.turn("continue");
  assert.deepEqual(saved(other), sibling);
  assert.equal((await s.standing({ agent: other })).state, "running");
});

test("a storage grant without an assignment cannot read or write, and a retired session cannot rejoin", async (t) => {
  const s = await setup(t);
  const { agent } = await s.create();
  const actor = s.hub.state.createActor(PERSON, {
    name: "Unassigned",
    bindings: [{ slot: "state", provider: s.control.id, export: "state" }],
  });
  const address = {
    actorId: actor.actorId,
    credential: s.hub.lease(actor.actorId),
    hubUrl: s.hubUrl,
    slots: { state: kv },
  };
  const channel = await s.join_(connect(address));
  await assert.rejects(
    channel.slots.state.call.get({ key: "plugin/counter/count" }),
    refused("forbidden"),
  );
  await assert.rejects(
    channel.slots.state.call.set({ key: agent, value: "bad" }),
    refused("forbidden"),
  );
  s.hub.revoke(actor.actorId);
  await channel.closed;
  await assert.rejects(connect(address), refused("forbidden"));
});

test("detaching an executor removes its routes and leases while retaining the coordinator's data", async (t) => {
  const s = await setup(t);
  const { agent } = await s.create();
  await s.turn("saved here");
  const executor = s.worker.actorId;
  const placement = s.person.exposed().find((x) => x.slot === "placement");
  assert(placement?.call.move && placement.call.register && placement.call.detach);
  const scope = s.control.data.agents()[0]?.scope;
  assert(scope);
  await placement.call.detach({ executor });
  assert.equal(s.hub.state.actor(scope).state, "closed");
  assert.equal(s.hub.connected(agent), false);
  assert.equal(
    s.hub.state.bindings(s.control.id).some((b) => b.provider === executor),
    false,
  );
  assert.deepEqual(s.control.data.executors(), []);
  assert.equal((await s.agents.status({ agent })).state, "down");
  const other = await s.second();
  await placement.call.move({ agent, executor: other });
  assert.deepEqual(await s.texts(), ["user: saved here", "assistant: ok"]);
  await placement.call.register({ executor });
  assert.equal(s.control.data.agents()[0]?.executor, other);
  assert.equal((await s.agents.status({ agent })).state, "running");
});

test("losing an executor closes its still-connected agent and storage channels", async (t) => {
  const s = await setup(t);
  const { agent } = await s.create();
  await s.turn("kept in the coordinator");
  const scope = s.control.data.agents()[0]?.scope;
  assert(scope);
  assert(s.hub.connected(scope));
  assert(s.hub.connected(agent));
  s.hub.state.closeActor(PERSON, s.worker.actorId);
  await until(() => !s.hub.connected(s.worker.actorId), "the worker to disconnect");
  assert(!s.hub.connected(agent));
  assert.equal(s.hub.state.actor(scope).state, "closed");
  const target = await s.second();
  const placement = s.person.exposed().find((x) => x.slot === "placement");
  assert(placement?.call.move);
  await placement.call.move({ agent, executor: target });
  assert.deepEqual(await s.texts(), ["user: kept in the coordinator", "assistant: ok"]);
});

test("a returning executor restores compatible agents independently and keeps the rest recoverable", async (t) => {
  const said: string[] = [];
  const s = await setup(t, [saying("notes", said)], [offer("notes")]);
  const { agent } = await s.create();
  let names = ["notes"];
  const management = await mountedOf(s, agent, () => names);
  await s.turn("remember this conversation");
  const { agent: other } = await s.agents.allocate({
    name: "Plain",
    creatable: "assistant",
    answers: {},
  });
  await s.give(other);
  await s.agents.stop({ agent: other });
  const previous = s.control.data.agents().find((r) => r.agent === other)?.scope;
  assert(previous);
  // The Hub already knows this executor. It joins with its own identity, without an owner call.
  await s.reconnect([]);
  await until(
    async () => (await s.standing({ agent: other })).state === "stopped",
    "the other agent to rejoin",
  );
  assert.equal(s.hub.state.actor(previous).state, "closed");
  const down = await s.standing({ agent });
  assert.equal(down.state, "down");
  assert.match(down.detail ?? "", /notes/);
  assert(!s.hub.connected(agent));
  names = [];
  await management.changed();
  await s.capabilities.unmount({ agent, mounted: "notes" });
  await s.agents.start({ agent });
  assert.deepEqual(await s.texts(), ["user: remember this conversation", "assistant: ok"]);
  assert.equal((await s.standing({ agent: other })).state, "stopped");
});

test("a refused start cannot arm a stopped agent and a detached executor needs explicit registration", async (t) => {
  const s = await setup(t);
  const { agent } = await s.create();
  const executor = s.worker.actorId;
  const placement = s.person.exposed().find((x) => x.slot === "placement");
  assert(placement?.call.detach && placement.call.register);
  await placement.call.detach({ executor });
  await s.agents.stop({ agent });
  await assert.rejects(s.agents.start({ agent }), refused("not_connected"));
  assert.equal(s.control.data.agents()[0]?.stopped, true);
  await s.reconnect();
  assert.deepEqual(s.control.data.executors(), []);
  assert.deepEqual((await s.agents.creatable({})).creatables, []);
  assert(!s.hub.connected(agent));
  await placement.call.register({ executor });
  assert.equal((await s.standing({ agent })).state, "stopped");
  await assert.rejects(s.talk.send({ text: "too soon" }), refused("busy"));
});

test("losing either one of an agent's channels closes the pair and leaves sibling sessions alone", async (t) => {
  const s = await setup(t);
  const { agent } = await s.create();
  await s.turn("keep across both drops");
  const { agent: other } = await s.agents.allocate({
    name: "Other",
    creatable: "assistant",
    answers: {},
  });
  const scopeOf = (agent: string) => s.control.data.agents().find((r) => r.agent === agent)?.scope;
  const otherScope = scopeOf(other);
  assert(otherScope);
  for (const channel of ["agent", "store"]) {
    const scope = scopeOf(agent);
    assert(scope);
    s.hub.revoke(channel === "agent" ? agent : scope);
    assert(!s.hub.connected(scope));
    assert(!s.hub.connected(agent));
    assert.equal(scopeOf(agent), undefined);
    assert.equal(s.hub.state.actor(scope).state, "closed");
    assert.equal(scopeOf(other), otherScope);
    assert.equal((await s.standing({ agent: other })).state, "running");
    await s.agents.start({ agent });
    assert(scopeOf(agent));
    assert.notEqual(scopeOf(agent), scope);
    assert.deepEqual(await s.texts(), ["user: keep across both drops", "assistant: ok"]);
  }
});

test("a reconnect cannot restore an executor grant the owner withdrew", async (t) => {
  const s = await setup(t);
  const { agent } = await s.create();
  const executor = s.worker.actorId;
  const routes = () =>
    s.hub.state
      .bindings(s.control.id)
      .filter((b) => b.consumer === s.control.id && b.provider === executor && b.exposed);
  const grant = routes().find((b) => b.export === "capabilities");
  assert(grant);
  s.hub.state.unexpose(PERSON, s.control.id, grant.slot);
  await until(() => !s.hub.connected(agent), "revocation of the assignment");
  await s.reconnect();
  assert.deepEqual(
    routes().map((b) => b.export),
    ["execution"],
  );
  assert.equal((await s.standing({ agent })).state, "down");
  await s.control.register(executor);
  assert.equal((await s.standing({ agent })).state, "running");
  assert.equal(routes().length, 2);
});

test("loss of placement ends the assignments even if their executor is still up", async (t) => {
  const s = await setup(t);
  const { agent } = await s.create();
  await s.turn("saved before the connection ended");
  const { scope } = s.control.data.agents()[0] ?? {};
  assert(scope);
  // Close just the coordinator's channel while preserving its identity and database.
  s.hub.lease(s.control.id);
  s.hub.revoke(s.control.id);
  assert(s.hub.connected(s.worker.actorId));
  assert(!s.hub.connected(agent));
  assert(!s.hub.connected(scope));
  assert.equal(s.hub.state.actor(scope).state, "closed");
  const saved = s.control.data.agents()[0];
  assert.equal(saved?.agent, agent);
  assert.equal(saved?.scope, undefined);
  assert.deepEqual(s.control.data.executors(), [s.worker.actorId]);
  await assert.rejects(s.control.register(s.worker.actorId), refused("not_connected"));
});
