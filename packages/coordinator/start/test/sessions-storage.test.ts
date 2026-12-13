import assert from "node:assert/strict";
import test from "node:test";
import type { BindingRecord, Hub } from "@agentorg/hub";
import { kv, llmSession } from "@agentorg/interfaces";
import { describeInterface } from "@agentorg/sdk";
import type { AgentData, RecordOfAgent } from "../src/data.ts";
import type { Executors } from "../src/executors.ts";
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
  };
  const sessions = createSessions(
    hub as unknown as Hub,
    "placement",
    data as unknown as AgentData,
    executors as unknown as Executors,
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
