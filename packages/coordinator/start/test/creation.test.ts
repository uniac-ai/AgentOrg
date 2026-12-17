import assert from "node:assert/strict";
import test from "node:test";
import type { BindingRecord, Hub } from "@agentorg/hub";
import {
  agentExecution,
  capabilityProvider,
  chat,
  kv,
  llmSession,
  PERSON,
} from "@agentorg/interfaces";
import { describeInterface, type ExposedSlot } from "@agentorg/sdk";
import { allocation } from "../src/allocation.ts";
import type { AgentData, RecordOfAgent } from "../src/data.ts";
import { createExecutors } from "../src/executors.ts";
import { createSessions } from "../src/sessions.ts";

function event<T>() {
  const listeners = new Set<(value: T) => void>();
  return {
    on(fn: (value: T) => void) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    send(value: T) {
      for (const fn of [...listeners]) fn(value);
    },
  };
}

// Two execution providers share a runtime ID. No accounts, transport or model calls.
async function setup(t: test.TestContext, stored?: RecordOfAgent[]) {
  const disconnected = event<string>(),
    connected = event<string>(),
    closed = event<string>();
  const removed = event<readonly BindingRecord[]>(),
    added = event<BindingRecord>();
  const roles = {
    execution: describeInterface(agentExecution),
    capabilities: describeInterface(capabilityProvider),
    chat: describeInterface(chat),
    model: describeInterface(llmSession),
  };
  const grants: BindingRecord[] = [],
    slots: ExposedSlot[] = [];
  const offline = new Set<string>(stored ? ["manager"] : []);
  const bindings = new Map<string, BindingRecord>();
  const changes = t.mock.fn();
  const revoking = event<string>();
  const assigned: string[] = [],
    released: string[] = [];
  const entry = (consumer: string, slot: string, provider: string, name: string) => ({
    consumer,
    slot,
    provider,
    export: name,
    at: "0",
    madeBy: PERSON,
    interface: slot,
  });
  const admit = t.mock.fn(async () => {});
  for (const actor of ["a", "b"]) {
    bindings.set(actor, entry(actor, "model", `service-${actor}`, "session"));
    for (const name of ["execution", "capabilities"] as const) {
      const slot = actor + name;
      grants.push({ ...entry("placement", slot, actor, name), exposed: true });
      const call =
        name === "execution"
          ? {
              describe: async () => ({
                creatable: {
                  id: "toy",
                  title: actor,
                  description: "",
                  instructions: actor,
                  asks: [],
                },
              }),
              async assign() {
                assigned.push(actor);
                await admit();
              },
              async stop() {
                return {};
              },
              async revoke() {
                released.push(actor);
                revoking.send(actor);
              },
            }
          : { capabilities: async () => ({ capabilities: [] }) };
      slots.push({
        slot,
        provider: { actor, export: name },
        described: roles[name],
        call,
      } as unknown as ExposedSlot);
    }
  }
  let created = 0;
  const chats = new Set<string>();
  if (stored) {
    for (const name of ["actors", "grants", "bindings"])
      grants.push({ ...entry("manager", name, "hub", name), interface: `hub.${name}@1` });
    for (const name of ["provider", "capabilities"])
      grants.push({ ...entry("manager", name, "placement", name), exposed: true });
    for (const slot of ["agents", "creation"])
      grants.push({ ...entry(PERSON, slot, "manager", slot), interface: `${slot}@1` });
  }
  for (const r of stored ?? [])
    bindings.set(r.agent, entry(r.agent, "model", `service-${r.executor}`, "session"));
  const state = {
    authenticate: (actor: string, input: string) => actor === "manager" && input === "",
    isManager: (actor: string) => actor === "manager",
    holds: (actor: string, role: string) => actor === "manager" && role === "grants",
    bindings: () => grants,
    binding(actor: string, slot: string) {
      if (actor === PERSON || actor === "manager")
        return grants.find((b) => b.consumer === actor && b.slot === slot);
      const route = bindings.get(actor);
      return route?.slot === slot ? route : undefined;
    },
    bind(_owner: string, b: BindingRecord) {
      bindings.set(b.consumer, b);
    },
    expose(caller: string, b: BindingRecord) {
      assert.equal(caller, "manager");
      chats.add(b.provider);
    },
    actor: () => ({ state: "open" }),
    declaration: (_actor: string, _side: string, name: keyof typeof roles) => ({
      iface: roles[name],
    }),
    resolveCall(actor: string, slot: string) {
      const binding = bindings.get(actor);
      if (binding?.slot === slot)
        return {
          binding,
          target: { iface: describeInterface(slot === "model" ? llmSession : kv) },
        };
    },
    createActor(_owner: string, input: { bindings: BindingRecord[] }) {
      const actorId = `made-${++created}`;
      if (input.bindings[0]) bindings.set(actorId, { ...input.bindings[0], consumer: actorId });
      return { actorId };
    },
    closeActor(_owner: string, actor: string) {
      chats.delete(actor);
      bindings.delete(actor);
      closed.send(actor);
    },
    onActorClosed: closed.on,
    onBindingsRemoved: removed.on,
    onBindingAdded: added.on,
  };
  const hub = {
    state,
    connected: (actor: string) => !offline.has(actor),
    onConnected: connected.on,
    onDisconnected: disconnected.on,
    revoke: disconnected.send,
    lease() {},
  } as unknown as Hub;
  const data = {
    agents: () => stored ?? [],
    executors: () => [],
    register() {},
    save() {},
    remove() {},
    assign() {
      return {};
    },
    revoke() {},
  } as unknown as AgentData;
  const executors = createExecutors(
    hub,
    "placement",
    data,
    { exposed: () => slots, onExposed: () => () => {} },
    {
      restore: async () => {},
      release: async () => {},
      lost: (id) => sessions.lost(id),
      offersChanged() {},
      catalogChanged: changes,
    },
  );
  const sessions = createSessions(hub, "placement", data, executors, !!stored);
  const api = allocation(hub, data, executors, sessions);
  t.after(async () => {
    await sessions.close();
    executors.close();
  });
  function drop(actor: string) {
    offline.add(actor);
    disconnected.send(actor);
  }
  function back(actor: string) {
    offline.delete(actor);
    connected.send(actor);
  }
  return {
    ...api,
    sessions,
    chats,
    bindings,
    grants,
    drop,
    back,
    created: () => created,
    executors,
    removed,
    added,
    admit,
    assigned,
    released,
    revoking,
    changes,
  };
}

const request = { name: "Scout", creatable: "toy", answers: {} };
const manager = { caller: "manager" };

async function handoff(
  f: Awaited<ReturnType<typeof setup>>,
  agents: ReadonlyMap<string, string>,
  placed = (_agent: string) => {},
) {
  const authority = f.sessions.managerFor("manager", "");
  const initial = authority.reconcile("manager", agents);
  await initial.ready;
  initial.check("hello");
  f.back("manager");
  initial.connect(placed);
  return authority;
}

async function managed(t: test.TestContext) {
  const f = await setup(t, []);
  await f.executors.register("a");
  await f.executors.register("b");
  const authority = await handoff(f, new Map());
  const offer = f.creatable().creatables[1];
  assert(offer);
  const { choice } = offer;
  const prepare = async (caller = PERSON) => {
    const ticket = authority.begin(caller, choice);
    const input = { ...request, choice, provision: ticket.provision };
    const made = await f.allocate(input, manager);
    const scope = f.sessions.records.get(made.agent)?.scope;
    assert(scope);
    return {
      ...made,
      scope,
      input,
      cancel: ticket.cancel,
      confirm: () => f.confirm({ ...made, choice }, manager),
      commit: (save = () => {}) => ticket.commit(made.agent, made.assignment, save),
    };
  };
  return { ...f, authority, choice, prepare };
}

test("only committed placements recover, even when discovery preceded management", async (t) => {
  const stored = ["kept", "unknown", "different"].map((agent) => ({
    agent,
    executor: "a",
    creatable: "toy",
    stopped: true,
    instructions: "a",
    answers: {},
  }));
  const f = await setup(t, stored);
  await f.executors.register("a");
  await f.sessions.restore("a");
  assert.deepEqual(f.assigned, []);
  await handoff(
    f,
    new Map([
      ["kept", "toy"],
      ["different", "other"],
    ]),
  );
  await f.sessions.serial("kept", async (r) => assert(f.sessions.active(r) && r.stopped));
  assert(f.sessions.assigned("kept"));
  assert.deepEqual(f.assigned, ["a"]);
  for (const agent of ["unknown", "different"]) {
    assert(f.sessions.records.has(agent));
    assert.equal(f.sessions.assigned(agent), false);
    assert.equal(f.sessions.leaseExecutor(agent), undefined);
    await assert.rejects(f.sessions.serial(agent, f.sessions.start));
    await assert.rejects(f.sessions.serial(agent, (r) => f.sessions.place(r, "b")));
  }
});

for (const accepted of [true, false]) {
  test(`Work gets a placement notice only after a delayed ${accepted ? "accepted" : "refused"} assignment`, async (t) => {
    const f = await setup(t, [
      {
        agent: "kept",
        executor: "a",
        creatable: "toy",
        stopped: true,
        instructions: "a",
        answers: {},
      },
    ]);
    const offered: string[] = [];
    const authority = await handoff(f, new Map([["kept", "toy"]]), (agent) => {
      offered.push(`${agent}:${authority.offer(agent)?.choice.executor}`);
    });
    let hello!: () => void;
    let reply!: () => void;
    const connected = new Promise<void>((resolve) => {
      hello = resolve;
    });
    const waiting = new Promise<void>((resolve) => {
      reply = resolve;
    });
    f.admit.mock.mockImplementationOnce(async () => {
      f.back("kept");
      hello();
      await waiting;
      if (!accepted) throw new Error("assignment refused");
    });
    await f.executors.register("a");
    const restore = f.sessions.restore("a");
    try {
      await Promise.race([connected, restore.then(() => assert.fail("No assignment"))]);
      assert.equal(authority.offer("kept"), undefined);
      assert.deepEqual(offered, []);
    } finally {
      reply();
    }
    await restore;
    assert.deepEqual(offered, accepted ? ["kept:a"] : []);
  });
}

test("only the deferred live assignment signals Work when its model connects last", async (t) => {
  const agents = ["waiting", "lost", "replaced", "withdrawn"];
  const f = await setup(
    t,
    agents.map((agent) => ({
      agent,
      executor: "a",
      creatable: "toy",
      stopped: true,
      instructions: "a",
      answers: {},
    })),
  );
  const offered: string[] = [];
  const eligible = new Map(agents.map((id) => [id, "toy"] as const));
  const authority = await handoff(f, eligible, (agent) => {
    offered.push(`${agent}:${authority.offer(agent)?.choice.executor}`);
  });
  f.drop("service-a");
  await f.executors.register("a");
  await f.executors.register("b");
  // This agent already uses the destination's model, so the move needs no grant change.
  const model = f.bindings.get("replaced");
  assert(model);
  model.provider = "service-b";
  await f.sessions.restore("a");
  for (const agent of agents) assert(f.sessions.active(f.sessions.record(agent)));
  assert.equal(authority.offer("waiting"), undefined);
  f.drop("lost");
  await f.sessions.serial("replaced", (r) => f.sessions.place(r, "b"));
  const route = f.bindings.get("withdrawn");
  assert(route);
  f.bindings.delete("withdrawn");
  f.removed.send([route]);
  f.bindings.set("withdrawn", route);
  f.added.send(route);
  f.drop("service-b");
  f.back("service-b");
  const before = offered.slice();
  f.back("service-a");
  assert.deepEqual(offered, ["replaced:b", "waiting:a"]);
  assert.deepEqual(before, ["replaced:b"]);
  f.drop("service-a");
  f.back("service-a");
  assert.deepEqual(offered, ["replaced:b", "waiting:a"]);
});

const kept = () => ({
  agent: "kept",
  executor: "a",
  creatable: "toy",
  stopped: false,
  instructions: "a",
  answers: {},
});

test("only the verified manager can prepare the saved assignments", async (t) => {
  const f = await setup(t, [kept()]);
  await f.executors.register("a");
  assert.throws(() => f.sessions.managerFor("manager", "invalid"));
  const authority = f.sessions.managerFor("manager", "");
  const made = new Map([["kept", "toy"]]);
  assert.throws(() => authority.reconcile("other", made));
  const route = f.grants.find((b) => b.consumer === "manager" && b.slot === "bindings");
  assert(route);
  route.mismatched = true;
  assert.throws(() => authority.reconcile("manager", made));
  assert.deepEqual(f.assigned, []);
});

test("a conflicting person route blocks preparation and a replacement blocks activation", async (t) => {
  const f = await setup(t, [kept()]);
  await f.executors.register("a");
  const authority = f.sessions.managerFor("manager", "");
  const route = f.grants.find((b) => b.consumer === PERSON && b.slot === "creation");
  assert(route);
  const prepare = () => authority.reconcile("manager", new Map([["kept", "toy"]]));
  route.provider = "other";
  assert.throws(prepare, /management route conflicts/);
  assert.deepEqual(f.assigned, []);
  route.provider = "manager";
  const initial = prepare();
  await initial.ready;
  f.back("manager");
  initial.check("person");
  route.mismatched = true;
  assert.throws(() => initial.connect(() => assert.fail()), /management route conflicts/);
  initial.close();
  assert.equal(f.sessions.assigned("kept"), false);
  assert.equal(f.sessions.records.get("kept")?.scope, undefined);
});

for (const fault of ["link", "disconnect", "regrant", "owner"] as const) {
  test(`an initial restore unwinds its assignment on manager ${fault} failure`, async (t) => {
    const f = await setup(t, [kept(), { ...kept(), agent: "unknown" }]);
    await f.executors.register("a");
    const authority = f.sessions.managerFor("manager", "");
    const initial = authority.reconcile("manager", new Map([["kept", "toy"]]));
    await initial.ready;
    const r = f.sessions.record("kept");
    const scope = r.scope;
    assert(scope && f.sessions.active(r));
    assert.equal(authority.offer("kept"), undefined);
    assert.equal(f.sessions.assigned("kept"), false);
    await assert.rejects(f.sessions.serial("kept", f.sessions.start));
    await assert.rejects(f.sessions.deliver("kept", [], "manager"));
    if (fault === "link") {
      const route = f.grants.find((b) => b.consumer === "manager" && b.export === "provider");
      assert(route);
      route.mismatched = true;
      assert.throws(() => initial.check("hello"));
    } else if (fault === "disconnect") {
      f.back("manager");
      f.drop("manager");
    } else {
      const route = f.grants.find((b) =>
        fault === "owner"
          ? b.consumer === PERSON && b.slot === "agents"
          : b.consumer === "manager" && b.slot === "grants",
      );
      assert(route);
      f.removed.send([route]);
      f.added.send(route);
    }
    f.back("manager");
    assert.throws(() => initial.connect(() => assert.fail()));
    initial.close();
    assert.throws(() => f.sessions.store(scope));
    await f.sessions.restore("a");
    assert(!r.scope && f.sessions.records.has("unknown"));
    assert.deepEqual(f.assigned, ["a"]);
    assert.deepEqual(f.released, ["a"]);
  });
}

test("a late accepted assignment cannot escape a cancelled startup after its bound", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const f = await setup(t, [kept()]);
  await f.executors.register("a");
  let entered!: () => void;
  let release!: () => void;
  const started = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const pending = new Promise<void>((resolve) => {
    release = resolve;
  });
  f.admit.mock.mockImplementationOnce(async () => {
    entered();
    await pending;
  });
  const authority = f.sessions.managerFor("manager", "");
  const revoked = new Promise<void>((resolve) => f.revoking.on(() => resolve()));
  const initial = authority.reconcile("manager", new Map([["kept", "toy"]]));
  try {
    await started;
    t.mock.timers.tick(5000);
    await initial.ready;
    initial.close();
  } finally {
    release();
  }
  await revoked;
  assert.equal(f.sessions.assigned("kept"), false);
  assert.equal(f.sessions.records.get("kept")?.scope, undefined);
  assert.deepEqual(f.released, ["a"]);
});

for (const loss of ["manager", "provider", "scope"] as const) {
  test(`a mounted tree queued before ${loss} replacement cannot confirm a successor`, async (t) => {
    const f = await setup(t, [kept()]);
    if (loss === "scope") await f.executors.register("a");
    await handoff(f, new Map([["kept", "toy"]]));
    const r = f.sessions.record("kept");
    // This operation is ahead of the delivery in the same agent's queue.
    const change = f.sessions.serial("kept", async () => {
      if (loss === "scope") {
        const first = r.scope;
        assert(first);
        await f.sessions.release(r);
        await f.sessions.place(r, "a");
        assert(r.scope && r.scope !== first);
      } else if (loss === "manager") {
        f.drop("manager");
        f.back("manager");
      } else {
        const grant = f.grants.find((b) => b.consumer === "manager" && b.export === "provider");
        assert(grant);
        f.removed.send([grant]);
        f.added.send(grant);
      }
    });
    const stale = f.sessions.deliver("kept", [], "manager");
    await change;
    await assert.rejects(stale);
    assert.equal(r.mounted, undefined);
    if (r.scope) await f.sessions.release(r);
    await f.sessions.deliver("kept", [], "manager");
    assert.deepEqual(r.mounted, []);
  });
}

test("only the preparation that joined can start a creation", async (t) => {
  const f = await setup(t, []);
  await f.executors.register("a");
  const unused = f.sessions.managerFor("manager", "");
  const current = await handoff(f, new Map());
  const offer = f.creatable().creatables[0];
  assert(offer);
  assert.throws(() => unused.begin(PERSON, offer.choice));
  current.begin(PERSON, offer.choice).cancel();
  assert.equal(f.created(), 0);
});

test("a replacement manager channel cannot reuse a pending or fresh creation", async (t) => {
  const f = await managed(t);
  const saved = await f.prepare();
  saved.confirm();
  saved.commit();
  const pending = await f.prepare();
  f.drop("manager");
  f.back("manager");
  assert.throws(pending.confirm);
  assert.throws(() => pending.commit());
  assert(!f.sessions.records.has(pending.agent));
  assert(f.sessions.assigned(saved.agent));
  assert(f.chats.has(saved.agent));
  assert.equal(f.sessions.leaseExecutor(saved.scope), "b");
  assert.throws(() => f.authority.begin(PERSON, f.choice));
});

test("a provisional lease admits both hellos, then only a durable save enables the agent", async (t) => {
  const f = await managed(t);
  await assert.rejects(f.allocate({ ...request, choice: f.choice }, manager));
  const unused = f.authority.begin(PERSON, f.choice);
  const input = { ...request, choice: f.choice, provision: unused.provision };
  await assert.rejects(f.allocate(input, { caller: "other" }));
  unused.cancel();
  await assert.rejects(f.allocate(input, manager));
  assert.equal(f.created(), 0);
  f.admit.mock.mockImplementationOnce(async () => {
    const [r] = f.sessions.records.values();
    assert(r?.scope);
    assert.equal(f.sessions.leaseExecutor(r.agent), "b");
    assert.equal(f.sessions.leaseExecutor(r.scope), "b");
    assert.equal(f.sessions.leaseExecutor("other"), undefined);
  });
  const p = await f.prepare();
  const inactive = () => {
    assert(!f.bindings.has(p.agent) && !f.chats.has(p.agent) && !f.sessions.assigned(p.agent));
    assert.throws(() => f.sessions.store(p.scope));
  };
  inactive();
  await assert.rejects(f.sessions.serial(p.agent, (r) => f.sessions.mounted(r, [])));
  assert.throws(() => p.commit());
  p.confirm();
  inactive();
  p.commit(inactive);
  p.cancel();
  assert(f.sessions.assigned(p.agent) && f.chats.has(p.agent));
  assert(f.sessions.store(p.scope));
  assert.equal(f.bindings.get(p.agent)?.provider, "service-b");
  assert.equal(f.authority.offer(p.agent)?.choice.executor, "b");
  f.drop(p.agent);
  assert.equal(f.sessions.leaseExecutor(p.agent), undefined);
  assert.equal(f.sessions.leaseExecutor(p.scope), undefined);
  assert.equal(f.authority.offer(p.agent), undefined);
});

test("a cancellation while assign is pending fences a late successful reply", async (t) => {
  const f = await managed(t);
  const ticket = f.authority.begin(PERSON, f.choice);
  f.admit.mock.mockImplementationOnce(async () => ticket.cancel());
  await assert.rejects(
    f.allocate({ ...request, choice: f.choice, provision: ticket.provision }, manager),
  );
  assert.equal(f.sessions.records.size, 0);
  assert.equal(f.bindings.size, 2);
  assert.deepEqual(f.released, ["b"]);
});

for (const loss of ["reply", "caller", "provider", "save"] as const) {
  test(`managed ${loss} loss retires only the matching preparation and refuses late activation`, async (t) => {
    const f = await managed(t);
    const sibling = await f.prepare();
    sibling.confirm();
    if (loss === "provider") sibling.commit();
    const p = await f.prepare("initiator");
    if (loss === "reply") p.cancel();
    else {
      p.confirm();
      if (loss === "save") {
        assert.throws(
          () =>
            p.commit(() => {
              throw new Error("not saved");
            }),
          /not saved/,
        );
      } else {
        const actor = loss === "caller" ? "initiator" : "service-b";
        f.drop(actor);
        f.back(actor);
      }
    }
    assert.throws(p.confirm);
    assert.throws(() => p.commit());
    await assert.rejects(f.allocate(p.input, manager));
    assert(!f.sessions.records.has(p.agent) && !f.chats.has(p.agent));
    assert(!f.bindings.has(p.agent) && !f.bindings.has(p.scope));
    assert.throws(() => f.sessions.store(p.scope));
    assert.equal(f.sessions.leaseExecutor(p.agent), undefined);
    if (loss !== "provider") sibling.commit();
    assert(f.sessions.assigned(sibling.agent) && f.chats.has(sibling.agent));
    assert.equal(f.sessions.leaseExecutor(sibling.scope), "b");
    assert.deepEqual(f.released, ["b"]);
  });
}

test("the catalog only publishes eligible executors, even before sign-in", async (t) => {
  const f = await setup(t);
  assert.deepEqual(f.creatable().creatables, []);
  await assert.rejects(f.allocate(request));
  assert.equal(f.created(), 0);
  const registration = f.executors.register("a");
  assert.deepEqual(f.creatable().creatables, []);
  await registration;
  await f.executors.register("b");
  const rows = f.creatable().creatables;
  assert.deepEqual(
    rows.map((row) => row.instructions),
    ["a", "b"],
  );
  assert.deepEqual(
    rows.map((row) => row.choice.executor),
    ["a", "b"],
  );
  assert.deepEqual(f.creatable().creatables, rows);
  assert.equal(f.changes.mock.callCount(), 2);
  const second = rows[1];
  assert(second);
  const { agent } = await f.allocate({ ...request, choice: second.choice });
  assert.equal(f.sessions.record(agent).instructions, "b");
  assert.equal(f.bindings.get(agent)?.provider, "service-b");
  await f.allocate(request);
  assert.deepEqual(f.assigned, ["b", "a"]);
});

test("an unavailable or superseded selection is refused before allocating any actor", async (t) => {
  const f = await setup(t);
  await f.executors.register("a");
  await f.executors.register("b");
  const [first, sibling] = f.creatable().creatables;
  await assert.rejects(f.allocate({ ...request, choice: { executor: "b", revision: "stale" } }));
  assert(first && sibling);
  f.drop("service-a");
  assert.deepEqual(f.creatable().creatables, [sibling]);
  await assert.rejects(f.allocate({ ...request, choice: first.choice }));
  f.back("service-a");
  assert.notDeepEqual(f.creatable().creatables[0]?.choice, first.choice);
  await assert.rejects(f.allocate({ ...request, choice: first.choice }));
  assert.equal(f.created(), 0);
  assert.deepEqual(f.assigned, []);
  assert.equal(f.changes.mock.callCount(), 4);
});

test("loss while the assignment is pending must refuse and retire the new actor", async (t) => {
  const f = await setup(t);
  await f.executors.register("a");
  f.admit.mock.mockImplementationOnce(async () => f.drop("service-a"));
  await assert.rejects(f.allocate(request));
  assert.equal(f.sessions.records.size, 0);
  assert.deepEqual(f.released, ["a"]);
  assert.equal(f.bindings.size, 2);
});

test("an executor model withdrawal during assignment cancels even an identical regrant", async (t) => {
  const f = await setup(t);
  await f.executors.register("a");
  const [first] = f.creatable().creatables;
  assert(first);
  f.admit.mock.mockImplementationOnce(async () => {
    const route = f.bindings.get("a");
    assert(route);
    f.bindings.delete("a");
    f.removed.send([route]);
    f.bindings.set("a", route);
    f.added.send(route);
  });
  await assert.rejects(f.allocate({ ...request, choice: first.choice }));
  assert.equal(f.sessions.records.size, 0);
  assert.deepEqual(f.released, ["a"]);
  assert.equal(f.bindings.size, 2);
  assert.notDeepEqual(f.creatable().creatables[0]?.choice, first.choice);
});

test("only the first uninterrupted assignment can confirm, and stopped agents remain assigned", async (t) => {
  const f = await setup(t);
  await f.executors.register("a");
  const [offer] = f.creatable().creatables;
  assert(offer);
  const { choice } = offer;
  assert.equal(f.sessions.assigned("unknown"), false);
  await assert.rejects(f.allocate({ ...request, choice, plugins: ["memory"] }));
  assert.equal(f.created(), 0);
  const { agent, assignment } = await f.allocate({ ...request, choice });
  assert(f.sessions.assigned(agent));
  assert.throws(() => f.confirm({ agent, choice, assignment: "wrong" }));
  f.confirm({ agent, choice, assignment });
  assert.throws(() => f.confirm({ agent, choice, assignment }));
  await f.sessions.serial(agent, f.sessions.stop);
  assert(f.sessions.record(agent).stopped && f.sessions.assigned(agent));
  const next = await f.allocate({ ...request, choice });
  const record = f.sessions.record(next.agent);
  await f.sessions.release(record);
  await f.sessions.place(record, choice.executor);
  assert(f.sessions.active(record));
  assert.throws(() => f.confirm({ ...next, choice }));
});

test("a model withdrawal before the first lease survives regrant and closes the provisional agent", async (t) => {
  const f = await setup(t);
  await f.executors.register("a");
  const making = f.allocate(request);
  const [agent] = f.sessions.records.keys();
  assert(agent);
  const route = f.bindings.get(agent);
  assert(route);
  f.removed.send([route]);
  f.added.send(route);
  await assert.rejects(making);
  assert.equal(f.sessions.assigned(agent), false);
  assert.deepEqual(f.assigned, []);
});
