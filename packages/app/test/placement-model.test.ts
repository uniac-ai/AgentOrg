// A model grant belongs to the agent. A move between executors may transfer only the
// source route. Each scripted catalog identifies the actual provider and export reached.
import assert from "node:assert/strict";
import test from "node:test";
import { programKit, startPlacement } from "@agentorg/coordinator";
import { Hub, listen, PERSON } from "@agentorg/hub";
import { agentControl, hubActors, llmSession } from "@agentorg/interfaces";
import { connect } from "@agentorg/sdk/client";
import { ASSISTANT, startEngine } from "assistant/engine";
import { type StartAgent, startExecutor } from "assistant/provider";
import { newFolder, until } from "./programs-kit.ts";

const unavailable = { code: "unavailable" };

async function setup(t: test.TestContext) {
  const home = newFolder("placement-model-");
  const hub = Hub.open(home);
  const { state } = hub;
  const server = await listen(hub);
  const hubUrl = server.url;
  const workerStops: (() => Promise<void>)[] = [];
  const clients: { close(): void }[] = [];
  const person = await connect({
    hubUrl,
    actorId: PERSON,
    credential: hub.lease(PERSON),
    declare: false,
    slots: { actors: hubActors },
  });
  const kit = programKit(
    { call: async (_slot, _method, input) => person.slots.actors.call.create(input as never) },
    { hubUrl, root: home, log() {} },
  );
  t.after(async () => {
    for (const stop of kit.closers) await stop();
    for (const stop of workerStops) await stop();
    for (const client of clients) client.close();
    person.close();
    await server.close();
    hub.close();
  });
  const control = await startPlacement(kit, hub);
  const ownerMove = () => person.exposed().find((s) => s.slot === "placement")?.call.move;
  await until(() => !!ownerMove(), "the owner's placement slot");
  const transfer = ownerMove();
  assert(transfer);
  const manager = await connect({
    hubUrl,
    ...state.createActor(PERSON, {
      name: "Manager",
      bindings: [{ slot: "agents", provider: control.id, export: "provider" }],
    }),
    slots: { agents: agentControl },
  });
  clients.push(manager);
  const agents = manager.slots.agents.call;
  const model = async (name: string) => {
    const identity = state.createActor(PERSON, { name });
    const client = await connect({
      hubUrl,
      ...identity,
      exports: { main: llmSession, other: llmSession },
    });
    clients.push(client);
    for (const [key, slot] of Object.entries(client.exports)) {
      slot.implement({
        models: () => ({ models: [{ id: name + key, name }] }),
        respond: () => assert.fail("No turns"),
        cancel: () => ({}),
      });
    }
    return { slot: "model", provider: identity.actorId, export: "main" };
  };
  const source = await model("source");
  const destination = await model("destination");
  const alternate = { ...source, export: "other" };
  const bind = (consumer: string, route?: typeof source) => {
    if (state.binding(consumer, "model")) state.unbind(PERSON, consumer, "model");
    if (route) state.bind(PERSON, { consumer, ...route });
  };
  const route = (actor: string) => state.binding(actor, "model");
  const catalog = async (agent: string) => (await agents.models({ agent })).models[0]?.id;
  const scope = (agent: string) => control.data.agents().find((r) => r.agent === agent)?.scope;
  const worker = async (route: typeof source, engine: StartAgent = startEngine) => {
    const machine = state.createActor(PERSON, { name: "Executor", bindings: [route] });
    const executor = machine.actorId;
    const join = () => startExecutor({ hubUrl, ...machine, creatable: ASSISTANT, engine });
    let running = await join();
    const leave = async () => {
      await running.close();
      await until(() => !hub.connected(executor), "worker disconnect");
    };
    workerStops.push(() => running.close());
    await control.register(executor);
    return {
      executor,
      leave,
      async reconnect() {
        await leave();
        running = await join();
      },
    };
  };
  const allocate = async (name: string) =>
    (await agents.allocate({ name, creatable: "assistant", answers: {} })).agent;
  const move = (agent: string, executor: string) => transfer({ agent, executor });
  return {
    hub,
    control,
    agents,
    source,
    destination,
    alternate,
    worker,
    bind,
    route,
    catalog,
    scope,
    allocate,
    move,
  };
}

test("a returning executor cannot replace its agent's chosen export or the peer's grant", async (t) => {
  const s = await setup(t);
  const worker = await s.worker(s.source);
  const subject = await s.allocate("Subject");
  const peer = await s.allocate("Peer");
  s.bind(subject, s.alternate);
  const grant = s.route(subject);
  assert.equal(await s.catalog(subject), "sourceother");
  await worker.reconnect();
  await until(() => s.hub.connected(subject) && s.hub.connected(peer), "both agents to rejoin");
  await s.control.register(worker.executor);
  assert.deepEqual(s.route(subject), grant);
  assert.equal(await s.catalog(subject), "sourceother");
  assert.equal(await s.catalog(peer), "sourcemain");
});

test("a withdrawn grant stays absent on return, registration, retry, start and stop until restored by the owner", async (t) => {
  const s = await setup(t);
  const worker = await s.worker(s.source);
  const subject = await s.allocate("Subject");
  const peer = await s.allocate("Peer");
  await s.agents.stop({ agent: subject });
  s.bind(subject);
  await worker.reconnect();
  await until(() => s.hub.connected(peer), "the peer to resume");
  await s.control.register(worker.executor);
  const down = await s.agents.status({ agent: subject });
  assert.equal(down.state, "down");
  assert.match(down.detail ?? "", /model/);
  const scope = s.scope(peer);
  await assert.rejects(s.move(subject, worker.executor), unavailable);
  await assert.rejects(s.agents.start({ agent: subject }), unavailable);
  await assert.rejects(s.agents.stop({ agent: subject }), unavailable);
  assert.equal(s.route(subject), undefined);
  assert(!s.hub.connected(subject));
  s.bind(subject, s.alternate);
  await s.move(subject, worker.executor);
  assert.equal((await s.agents.status({ agent: subject })).state, "stopped");
  assert.equal(await s.catalog(subject), "sourceother");
  assert.equal(s.scope(peer), scope);
  assert.equal(await s.catalog(peer), "sourcemain");
});

test("allocation cannot recreate a model grant withdrawn before the first lease", async (t) => {
  const s = await setup(t);
  await s.worker(s.source);
  const data = s.control.data;
  const save = data.save.bind(data);
  t.mock.method(
    data,
    "save",
    (r: Parameters<typeof save>[0]) => {
      save(r);
      assert.equal(s.route(r.agent)?.provider, s.source.provider);
      s.bind(r.agent);
    },
    { times: 1 },
  );
  await assert.rejects(s.allocate("Subject"), unavailable);
  assert.equal(data.agents().length, 0);
});

test("an owner move requires an existing source or destination route before drain", async (t) => {
  const s = await setup(t);
  const original = await s.worker(s.source);
  const agent = await s.allocate("Subject");
  const { executor } = await s.worker(s.destination);
  const before = s.scope(agent);
  for (const route of [undefined, s.alternate]) {
    s.bind(agent, route);
    const retained = s.route(agent);
    await assert.rejects(s.move(agent, executor), unavailable);
    assert.deepEqual(s.route(agent), retained);
    assert.equal(s.scope(agent), before);
    assert(s.hub.connected(agent));
  }
  s.bind(agent, s.source);
  await original.leave();
  await s.move(agent, executor);
  assert.equal(await s.catalog(agent), "destinationmain");
});

test("with a closed source only an explicit destination grant permits recovery", async (t) => {
  const s = await setup(t);
  const original = await s.worker(s.source);
  const agent = await s.allocate("Subject");
  const { executor } = await s.worker(s.destination);
  s.hub.state.closeActor(PERSON, original.executor);
  await until(() => !s.hub.connected(agent), "source loss");
  await assert.rejects(s.move(agent, executor), unavailable);
  s.bind(agent, s.destination);
  const grant = s.route(agent);
  await s.move(agent, executor);
  assert.deepEqual(s.route(agent), grant);
  assert.equal(await s.catalog(agent), "destinationmain");
});

for (const [edit, who, route] of [
  ["withdraw", "agent", undefined],
  ["replace", "agent", "alternate"],
  ["regrant", "agent", "source"],
  ["source", "source", "source"],
  ["destination", "destination", "destination"],
] as const) {
  test(`a move preserves a grant changed during drain (${edit})`, async (t) => {
    const s = await setup(t);
    let interrupt: (() => void) | undefined;
    const original = await s.worker(s.source, (ctx, options) => {
      const engine = startEngine(ctx, options);
      return {
        ...engine,
        async close() {
          interrupt?.();
          interrupt = undefined;
          await engine.close();
        },
      };
    });
    const agent = await s.allocate("Subject");
    const { executor } = await s.worker(s.destination);
    const retained = { agent, source: original.executor, destination: executor }[who];
    let changed: ReturnType<typeof s.route>;
    interrupt = () => {
      s.bind(retained, route && s[route]);
      changed = s.route(retained);
    };
    await assert.rejects(s.move(agent, executor), unavailable);
    assert.equal(interrupt, undefined);
    assert.deepEqual(s.route(retained), changed);
    assert.equal(s.scope(agent), undefined);
    s.bind(agent, s.destination);
    await s.move(agent, executor);
    assert.equal(await s.catalog(agent), "destinationmain");
  });
}

test("a late edit survives failed destination admission and retry on that executor", async (t) => {
  const s = await setup(t);
  await s.worker(s.source);
  const agent = await s.allocate("Subject");
  let once = true;
  const { executor } = await s.worker(s.destination, (ctx, options) => {
    if (once) {
      once = false;
      s.bind(agent, s.alternate);
    }
    return startEngine(ctx, options);
  });
  await assert.rejects(s.move(agent, executor), unavailable);
  assert.equal(s.scope(agent), undefined);
  const grant = s.route(agent);
  await s.move(agent, executor);
  assert.deepEqual(s.route(agent), grant);
  assert.equal(await s.catalog(agent), "sourceother");
});
