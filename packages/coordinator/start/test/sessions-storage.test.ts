import assert from "node:assert/strict";
import test from "node:test";
import type { BindingRecord, Hub } from "@agentorg/hub";
import { agentExecution, capabilityProvider, kv, llmSession, PERSON } from "@agentorg/interfaces";
import { describeInterface, type ExposedSlot } from "@agentorg/sdk";
import type { AgentData, RecordOfAgent } from "../src/data.ts";
import { createExecutors, type Executors } from "../src/executors.ts";
import { createSessions } from "../src/sessions.ts";

function pause() {
  let enter!: () => void;
  let resume!: () => void;
  const entered = new Promise<void>((done) => {
    enter = done;
  });
  const wait = new Promise<void>((done) => {
    resume = done;
  });
  return {
    entered,
    resume,
    run() {
      enter();
      return wait;
    },
  };
}

function event<T>() {
  const listeners = new Set<(value: T) => void>();
  return {
    on(fn: (value: T) => void) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    send(value: T) {
      for (const fn of listeners) fn(value);
    },
  };
}

// No transport. A fabricated grant can disappear before its removal is announced.
function setup(t: test.TestContext, late = false) {
  const grants = new Map<string, BindingRecord>();
  const handles = new Map<string, symbol>();
  const saved = new Map<string, boolean>();
  type Intent = Pick<RecordOfAgent, "stopped" | "mounted">;
  const assigned = new Map<string, Intent>();
  const revoked: string[] = [],
    closed: string[] = [],
    events: string[] = [];
  const admission = pause(),
    drain = pause();
  if (!late) admission.resume();
  const removed = event<readonly BindingRecord[]>();
  const retired = event<string>();
  const connected = event<string>(),
    disconnected = event<string>();
  const model = (consumer: string) => ({
    consumer,
    slot: "model",
    provider: "fixture",
    export: "model",
  });
  const binding = (actor: string, slot: string) =>
    slot === "model" ? model(actor) : grants.get(actor);
  let next = 0;
  const state = {
    onActorClosed: retired.on,
    onBindingAdded: () => () => {},
    onBindingsRemoved: removed.on,
    binding,
    resolveCall(actor: string, slot: string) {
      const grant = binding(actor, slot);
      const iface = slot === "state" ? describeInterface(kv) : describeInterface(llmSession);
      if (grant?.slot === slot) return { binding: grant, target: { iface } };
    },
    createActor(
      _: string,
      { bindings }: { bindings: [Pick<BindingRecord, "slot" | "provider" | "export">] },
    ) {
      const actorId = `scope-${++next}`;
      const info = { interface: describeInterface(kv).id, at: "0", madeBy: "owner" };
      grants.set(actorId, { ...info, ...bindings[0], consumer: actorId });
      return { actorId };
    },
    closeActor(_: string, actor: string) {
      closed.push(actor);
      grants.delete(actor);
    },
  };
  const hub = {
    state,
    connected: () => true,
    lease: () => {},
    onConnected: connected.on,
    onDisconnected: disconnected.on,
    revoke(actor: string) {
      revoked.push(actor);
      disconnected.send(actor);
    },
  };
  const data = {
    agents: () => [],
    save: ({ agent, stopped }: RecordOfAgent) => saved.set(agent, stopped),
    remove: (agent: string) => handles.delete(agent),
    revoke: (agent: string) => handles.delete(agent),
    assign(agent: string) {
      const current = Symbol();
      handles.set(agent, current);
      return {
        async get() {
          if (handles.get(agent) !== current) throw new Error("stale handle");
          return { value: agent };
        },
      };
    },
  };
  const run = {
    start: async () => ({}),
    stop: async () => ({}),
    mounted: async () => ({}),
    status: async () => ({ state: "idle" }),
    assign({ store, stopped, mounted }: { store: string } & Intent) {
      assigned.set(store, { stopped, mounted });
      events.push(store);
      return admission.run();
    },
    async revoke({ store }: { store: string }) {
      await drain.run();
      events.push(`drained ${store}`);
    },
  };
  const runtime = { run };
  const executors = {
    get: () => runtime,
    destination: () => ({ runtime, model: model("worker") }),
  } as unknown as Executors;
  const sessions = createSessions(
    hub as unknown as Hub,
    "placement",
    data as unknown as AgentData,
    executors,
  );
  t.after(async () => {
    admission.resume();
    drain.resume();
    await sessions.close();
  });
  function add(agent: string): RecordOfAgent {
    const defaults = { creatable: "unit", instructions: "", answers: {}, stopped: false };
    const r = { agent, executor: "worker", ...defaults };
    sessions.records.set(agent, r);
    return r;
  }
  function withdraw(scope: string) {
    const grant = grants.get(scope);
    assert(grant);
    grants.delete(scope);
    removed.send([grant]);
    return grant;
  }
  const place = (r: RecordOfAgent) =>
    sessions.serial(r.agent, (a) => sessions.place(a, a.executor));
  return {
    sessions,
    executors,
    hub,
    disconnected,
    data,
    run,
    saved,
    assigned,
    add,
    place,
    withdraw,
    grants,
    removed,
    retired,
    connected,
    revoked,
    closed,
    events,
    admission,
    drain,
  };
}

test("a work folder loses its exact assignment before drain and cannot follow a return", async (t) => {
  const f = setup(t);
  const a = f.add("one");
  const sibling = f.add("two");
  assert.equal(f.sessions.assignment(a.agent), undefined);
  await f.place(a);
  await f.place(sibling);
  const first = f.sessions.assignment(a.agent);
  const other = f.sessions.assignment(sibling.agent);
  assert(first && other);
  const stop = f.sessions.serial(a.agent, f.sessions.release);
  await f.drain.entered;
  assert(first.aborted);
  assert.equal(f.sessions.assignment(a.agent), undefined);
  assert.equal(f.sessions.assignment(sibling.agent), other);
  assert(!other.aborted);
  f.drain.resume();
  await stop;
  await f.place(a);
  const next = f.sessions.assignment(a.agent);
  assert(next && next !== first && !next.aborted);
});

test("only the exact storage removal ends an assignment and expires its handle", async (t) => {
  const f = setup(t);
  const a = f.add("one"),
    b = f.add("two");
  await Promise.all([f.place(a), f.place(b)]);
  const old = a.scope,
    sibling = b.scope;
  assert(old && sibling);
  const held = f.sessions.store(old);
  const other = f.sessions.store(sibling);
  const grant = f.grants.get(old);
  assert(grant);
  for (const change of [
    { slot: "other" },
    { provider: "other" },
    { export: "other" },
    { exposed: true as const },
  ])
    f.removed.send([{ ...grant, ...change }]);
  assert(f.sessions.active(a));
  const lost = f.withdraw(old);
  assert.equal(a.scope, undefined);
  assert(!f.sessions.active(a));
  assert.throws(() => f.sessions.store(old), { code: "forbidden" });
  await assert.rejects(held.get({ key: "k" }), /stale/);
  await f.drain.entered;
  assert.deepEqual(f.revoked.sort(), [a.agent, old].sort());
  assert.deepEqual(f.closed, [old]);
  assert(f.sessions.active(b));
  assert.equal(f.sessions.store(sibling), other);
  f.drain.resume();
  await f.place(a);
  f.removed.send([lost]);
  f.connected.send(old);
  assert(a.scope && a.scope !== old && f.sessions.active(a));
  assert.notEqual(f.sessions.store(a.scope), held);
  await assert.rejects(held.get({ key: "k" }), /stale/);
});

for (const loss of ["removal", "incompatible reconnect"]) {
  test(`a planned drain retains storage only until ${loss} and cleans up once`, async (t) => {
    const f = setup(t);
    const a = f.add("one");
    await f.place(a);
    const old = a.scope;
    assert(old);
    const held = f.sessions.store(old);
    const stop = f.sessions.serial(a.agent, f.sessions.release);
    await f.drain.entered;
    assert.equal(f.sessions.store(old), held);
    if (loss === "removal") f.withdraw(old);
    else {
      const binding = f.grants.get(old);
      assert(binding);
      binding.mismatched = true;
      f.connected.send(old);
    }
    assert.equal(a.scope, undefined);
    assert.throws(() => f.sessions.store(old), { code: "forbidden" });
    await assert.rejects(held.get({ key: "k" }), /stale/);
    f.drain.resume();
    await stop;
    assert.deepEqual(f.events, [old, `drained ${old}`]);
    assert.deepEqual(f.closed, [old]);
  });
}

for (const reader of ["status", "store"]) {
  test(`${reader} denies a silently missing route without ending the assignment`, async (t) => {
    const f = setup(t);
    const a = f.add("one");
    await f.place(a);
    const scope = a.scope;
    assert(scope);
    f.grants.delete(scope);
    if (reader === "status") assert.equal((await f.sessions.status(a.agent)).state, "down");
    else assert.throws(() => f.sessions.store(scope), { code: "forbidden" });
    assert.equal(a.scope, scope);
    assert.deepEqual(f.revoked, []);
    assert.deepEqual(f.closed, []);
  });
}

test("a late admission cannot revive a withdrawn scope or let a queued retry skip cleanup", async (t) => {
  const f = setup(t, true);
  const a = f.add("one");
  const start = f.place(a);
  await f.admission.entered;
  const old = a.scope;
  assert(old);
  const results = Promise.allSettled([start, f.place(a)]);
  f.withdraw(old);
  assert.equal(a.scope, undefined);
  f.admission.resume();
  await f.drain.entered;
  assert.equal(a.scope, undefined);
  f.drain.resume();
  assert.deepEqual(
    (await results).map((r) => r.status),
    ["rejected", "fulfilled"],
  );
  assert.deepEqual(f.events, [old, `drained ${old}`, a.scope]);
  assert.deepEqual(f.closed, [old]);
  assert(f.sessions.active(a));
  assert.notEqual(a.scope, old);
});

test("retiring the agent immediately after withdrawal still drains the old scope once", async (t) => {
  const f = setup(t);
  const a = f.add("one");
  await f.place(a);
  const old = a.scope;
  assert(old);
  f.withdraw(old);
  f.retired.send(a.agent);
  assert(!f.sessions.records.has(a.agent));
  f.drain.resume();
  await assert.rejects(f.place(a), { code: "unknown" });
  assert.deepEqual(f.events, [old, `drained ${old}`]);
  assert.deepEqual(f.closed, [old]);
});

for (const action of ["start", "stop", "mounted"] as const) {
  test(`a late ${action} reply cannot acknowledge a lost assignment or change recovery`, async (t) => {
    const f = setup(t);
    const a = f.add("one"),
      b = f.add("two");
    a.stopped = action === "start";
    await Promise.all([f.place(a), f.place(b)]);
    const old = a.scope,
      sibling = b.scope;
    assert(old && sibling);

    const reply = pause();
    f.run[action] = async () => {
      await reply.run();
      return {};
    };
    const { sessions } = f;
    const pending = sessions.serial(
      a.agent,
      action === "mounted" ? (r) => sessions.mounted(r, []) : sessions[action],
    );
    await reply.entered;
    f.withdraw(old);
    reply.resume();
    f.drain.resume();
    const [answer] = await Promise.allSettled([pending]);
    const saved = f.saved.get(a.agent);
    await sessions.restore(a.executor);

    assert(a.scope && a.scope !== old && sessions.active(a));
    const stopped = action !== "mounted";
    assert.equal(saved, stopped);
    assert.equal(a.stopped, stopped);
    assert.deepEqual(f.assigned.get(a.scope), { stopped, mounted: stopped ? undefined : [] });
    assert.equal(b.scope, sibling);
    assert(sessions.active(b) && !b.stopped);
    assert.equal(answer.status, "rejected");
  });
}

test("a pending status cannot report its old runtime or a replacement", async (t) => {
  const f = setup(t);
  const a = f.add("one");
  await f.place(a);
  const old = a.scope;
  assert(old);
  const reply = pause();
  f.run.status = async () => {
    await reply.run();
    return { state: "running" };
  };
  const pending = f.sessions.status(a.agent);
  await reply.entered;
  f.withdraw(old);
  f.drain.resume();
  await f.place(a);
  assert(a.scope !== old && f.sessions.active(a));
  f.run.status = async () => ({ state: "starting" });
  reply.resume();
  const [answer] = await Promise.allSettled([pending]);
  if (answer.status === "fulfilled") assert.equal(answer.value.state, "down");
  else assert.equal(answer.reason.code, "not_connected");
  assert.equal((await f.sessions.status(a.agent)).state, "starting");
});

for (const [action, failCleanup] of [
  ["start", false],
  ["start", true],
  ["stop", false],
  ["mounted", false],
] as const) {
  test(`a failed ${action} save preserves previous intent${failCleanup ? " even if cleanup cannot save" : ""}`, async (t) => {
    const f = setup(t);
    const { sessions } = f;
    const a = f.add("one"),
      b = f.add("two");
    const starting = action === "start";
    a.stopped = starting;
    await Promise.all([f.place(a), f.place(b)]);
    const old = a.scope,
      sibling = b.scope;
    assert(old && sibling);
    if (action === "mounted")
      await sessions.serial(a.agent, (r) =>
        sessions.mounted(r, [{ mounted: "prior", capability: "notes", arguments: {} }]),
      );
    const previous = { stopped: a.stopped, mounted: a.mounted };
    const dispatch = t.mock.method(f.run, action);
    const failure = new Error("intent save failed");
    const save = f.data.save;
    const writes: (typeof previous)[] = [];
    f.data.save = (r) => {
      if (r.agent === a.agent) {
        writes.push({ stopped: r.stopped, mounted: r.mounted });
        if (writes.length === 1) throw failure;
        if (failCleanup && writes.length === 2) throw new Error("cleanup save failed");
      }
      return save(r);
    };
    f.drain.resume();
    await assert.rejects(
      sessions.serial(
        a.agent,
        action === "mounted" ? (r) => sessions.mounted(r, []) : sessions[action],
      ),
      (error) => error === failure,
    );
    assert.equal(dispatch.mock.callCount(), starting ? 1 : 0);
    assert.deepEqual({ stopped: a.stopped, mounted: a.mounted }, previous);
    assert.equal(f.saved.get(a.agent), previous.stopped);
    assert.equal(a.scope, starting ? undefined : old);
    if (!starting) await sessions.serial(a.agent, sessions.release);
    assert.deepEqual(writes.slice(1), [previous]);
    assert.deepEqual(f.closed, [old]);
    assert.deepEqual(f.revoked, [a.agent, old]);
    assert.deepEqual(f.events, [old, sibling, `drained ${old}`]);
    await sessions.restore(a.executor);
    assert(a.scope && a.scope !== old && sessions.active(a));
    assert.deepEqual(f.assigned.get(a.scope), previous);
    assert.equal(b.scope, sibling);
    assert(sessions.active(b) && !b.stopped);
  });
}

// Feed the real executor loss callbacks from the same in-memory stores and channels.
async function workers(t: test.TestContext, f: ReturnType<typeof setup>) {
  const roles = {
    execution: describeInterface(agentExecution),
    capabilities: describeInterface(capabilityProvider),
  };
  const exposed = event<void>();
  const offers = t.mock.fn();
  const grants: BindingRecord[] = [],
    slots: ExposedSlot[] = [];
  function add(actor: string, name: keyof typeof roles) {
    const slot = actor + name,
      described = roles[name];
    const meta = { consumer: "placement", interface: described.id, madeBy: PERSON, at: "0" };
    grants.push({ ...meta, slot, provider: actor, export: name, exposed: true });
    const provider = { actor, export: name };
    const call =
      name === "execution"
        ? { ...f.run, describe: async () => ({ creatable: { id: "unit" } }) }
        : { capabilities: async () => ({ capabilities: [] }) };
    slots.push({ slot, described, provider, call } as unknown as ExposedSlot);
  }
  const state = {
    ...f.hub.state,
    bindings: () => grants,
    declaration: (_actor: string, _side: string, name: keyof typeof roles) => ({
      iface: roles[name],
    }),
  };
  const adapter = createExecutors(
    { ...f.hub, state } as unknown as Hub,
    "placement",
    { executors: () => [], register() {} } as unknown as AgentData,
    { exposed: () => slots, onExposed: exposed.on },
    {
      restore: f.sessions.restore,
      release: f.sessions.detach,
      lost: f.sessions.lost,
      offersChanged: offers,
    },
  );
  t.after(() => adapter.close());
  f.executors.get = adapter.get;
  f.executors.destination = adapter.destination;
  for (const actor of ["worker", "other"]) {
    add(actor, "execution");
    add(actor, "capabilities");
    await adapter.register(actor);
  }
  offers.mock.resetCalls();
  function withdraw() {
    f.removed.send(grants.splice(0, 1));
    slots.shift();
    exposed.send();
  }
  return { adapter, offers, withdraw, restore: () => add("worker", "execution") };
}

for (const [loss, count, notifications] of [
  ["selected grant", 2, 1],
  ["placement", 3, 2],
  ["two stores", 2, 0],
] as const) {
  test(`cleanup save failure during loss of ${loss}`, async (t) => {
    const f = setup(t),
      { sessions } = f;
    const { adapter, offers, withdraw, restore } = await workers(t, f);
    const a = f.add("one"),
      b = f.add("two"),
      peer = f.add("peer");
    a.stopped = true;
    peer.executor = "other";
    const agents = [a, b, peer];
    await Promise.all(agents.map(f.place));
    await sessions.serial(b.agent, (r) => sessions.mounted(r, []));
    const peerScope = peer.scope;
    const affected = agents.slice(0, count).map((r) => {
      const { scope, stopped, mounted } = r;
      assert(scope && sessions.active(r));
      return { r, scope, handle: sessions.store(scope), intent: { stopped, mounted } };
    });
    const scopes = affected.map((x) => x.scope);
    let saves = 0;
    const save = f.data.save;
    f.data.save = (r) => {
      if (++saves === 1) throw new Error("cleanup save failed");
      return save(r);
    };
    f.drain.resume();
    if (loss === "placement") f.disconnected.send("placement");
    else if (loss === "selected grant") withdraw();
    else
      f.removed.send(
        scopes.map((scope) => {
          const grant = f.grants.get(scope);
          assert(grant);
          f.grants.delete(scope);
          return grant;
        }),
      );
    assert.equal(saves, count);
    assert.equal(offers.mock.callCount(), notifications);
    assert.deepEqual(f.closed, scopes);
    const leases = affected.flatMap(({ r, scope }) => [r.agent, scope]);
    assert.deepEqual(f.revoked, leases);
    assert.equal((await sessions.status(a.agent)).detail, "Its session is disconnected.");
    for (const { r, scope, handle } of affected) {
      assert.equal(r.scope, undefined);
      assert.throws(() => sessions.store(scope), { code: "forbidden" });
      await assert.rejects(handle.get({ key: "k" }), /stale/);
      await sessions.serial(r.agent, async () => {});
    }
    const drains = loss === "two stores" ? scopes.map((scope) => `drained ${scope}`) : [];
    assert.deepEqual(f.events.slice(3), drains);
    if (loss === "selected grant") restore();
    await adapter.register("worker");
    if (loss === "placement") await adapter.register("other");
    for (const { r, scope, intent } of affected) {
      assert(r.scope && r.scope !== scope && sessions.active(r));
      assert.deepEqual(f.assigned.get(r.scope), intent);
    }
    if (loss !== "placement") assert(peer.scope === peerScope && sessions.active(peer));
  });
}
