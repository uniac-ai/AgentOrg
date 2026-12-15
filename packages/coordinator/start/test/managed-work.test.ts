// Genuine Hub transactions, with inert committed records and no channels.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { type Hub, HubState } from "@agentorg/hub";
import {
  agentControl,
  agents,
  capability,
  capabilityProvider,
  creation,
  HUB,
  hubActors,
  hubBindings,
  hubGrants,
  PERSON,
  tools,
} from "@agentorg/interfaces";
import { describeInterface } from "@agentorg/sdk";
import type { Executors } from "../src/executors.ts";
import { managedAgents } from "../src/managed.ts";

function setup(t: test.TestContext, withTools = true) {
  const root = mkdtempSync(join(tmpdir(), "work-bindings-"));
  const state = HubState.open(root);
  t.after(() => {
    state.close();
    rmSync(root, { recursive: true, force: true });
  });
  const provider = state.createActor(PERSON, { name: "Placement" }).actorId;
  const identity = state.createActor(PERSON, {
    name: "Manager",
    bindings: ["actors", "grants", "bindings"].map((slot) => ({
      slot,
      provider: HUB,
      export: slot,
    })),
  });
  const manager = identity.actorId;
  const agent = state.createActor(PERSON, { name: "Helper" }).actorId;
  state.declareExternal(provider, {
    slots: {},
    exports: {
      provider: describeInterface(agentControl),
      capabilities: describeInterface(capabilityProvider),
    },
  });
  const routes = { agents: describeInterface(agents), creation: describeInterface(creation) };
  state.declareExternal(manager, {
    slots: {
      actors: describeInterface(hubActors),
      bindings: describeInterface(hubBindings),
      grants: describeInterface(hubGrants),
    },
    exports: routes,
  });
  state.declareExternal(PERSON, { slots: routes, exports: {} });
  for (const slot of Object.keys(routes))
    state.bind(PERSON, { consumer: PERSON, slot, provider: manager, export: slot });
  state.exposePair(PERSON, { provider, to: manager, exports: ["provider", "capabilities"] });
  state.declareExternal(agent, {
    slots: {},
    exports: {
      capability: describeInterface(capability),
      ...(withTools ? { tools: describeInterface(tools) } : {}),
    },
  });
  const other = state.createActor(PERSON, { name: "Other" });
  let joined = false;
  let disconnected!: (actor: string) => void;
  const hub = {
    state,
    connected: (actor: string) => actor !== other.actorId && (actor !== manager || joined),
    onDisconnected(fn: typeof disconnected) {
      disconnected = fn;
      return () => {};
    },
  } as unknown as Hub;
  const choice = { executor: "worker", revision: "one" };
  const runtime = {
    choice,
    definition: { id: "assistant", capability: { views: [{ slot: "work" }] } },
  };
  const executors = { get: () => runtime, current: () => true } as unknown as Executors;
  const row = {
    agent,
    executor: choice.executor,
    creatable: "assistant",
    instructions: "",
    answers: {},
    stopped: false,
    scope: "first",
  };
  const rows = new Map([[agent, row]]);
  const access = managedAgents(
    hub,
    provider,
    executors,
    rows,
    () => true,
    async () => {},
    () => {},
  );
  const unused = access.managerFor(manager, identity.credential);
  const authority = access.managerFor(manager, identity.credential);
  const initial = authority.reconcile(manager, new Map([[agent, row.creatable]]));
  joined = true;
  const placed = t.mock.fn();
  initial.connect(placed);
  t.after(() => access.close());
  const run = (apply: (slots: readonly string[]) => undefined) =>
    authority.withWork(agent, choice, apply);
  const holder = state.createActor(PERSON, { name: "Maker" }).actorId;
  const reach = () => authority.reachWork(agent, choice, holder, "work");
  const replace = () => {
    joined = false;
    disconnected(manager);
    joined = true;
  };
  const second = () => access.managerFor(other.actorId, other.credential);
  return {
    state,
    agent,
    row,
    rows,
    runtime,
    run,
    reach,
    holder,
    authority,
    unused,
    second,
    replace,
    placed,
    notify: () => access.placed(row),
  };
}

for (const fault of ["second", "save", "record", "assignment", "revision"] as const) {
  test(`Work rolls back both actual grants on ${fault} failure`, (t) => {
    const f = setup(t, fault !== "second");
    const before = f.state.bindings(PERSON);
    const audit = f.state.audit();
    const original = f.state.withExposures.bind(f.state);
    t.mock.method(f.state, "withExposures", (...args: Parameters<typeof original>) => {
      original(args[0], args[1], (slots) => {
        if (fault === "record") f.rows.set(f.agent, { ...f.row });
        if (fault === "assignment") f.row.scope = "next";
        if (fault === "revision") f.runtime.choice = { executor: "worker", revision: "two" };
        return args[2](slots);
      });
    });
    let saved = false;
    assert.throws(() =>
      f.run(() => {
        saved = true;
        throw new Error("save refused");
      }),
    );
    assert.equal(saved, fault === "save");
    assert.deepEqual(f.state.bindings(PERSON), before);
    assert.deepEqual(f.state.audit(), audit);
  });
}

test("Work reuses exact owner slots, preserving a prior grant on rollback and a replacement after commit", (t) => {
  const { state, agent, run } = setup(t);
  const slot = state.expose(PERSON, {
    provider: agent,
    export: "capability",
    to: PERSON,
    as: "kept",
  }).slot;
  const prior = state.bindings(PERSON);
  assert.throws(
    () =>
      run(() => {
        throw new Error("save refused");
      }),
    /save refused/,
  );
  assert.deepEqual(state.bindings(PERSON), prior);
  const replacement = state.createActor(PERSON, { name: "Other" }).actorId;
  state.declareExternal(replacement, { slots: {}, exports: { tools: describeInterface(tools) } });
  let selected = "";
  const stop = state.onBindingAdded((b) => {
    if (b.provider !== agent || b.export !== "tools") return;
    state.unexpose(PERSON, PERSON, b.slot);
    state.expose(PERSON, { provider: replacement, to: PERSON, export: "tools", as: b.slot });
  });
  run(([first, second]) => {
    assert.equal(first, slot);
    assert(second);
    selected = second;
    assert.equal(state.binding(PERSON, selected)?.provider, agent);
  });
  stop();
  assert.equal(state.binding(PERSON, slot)?.provider, agent);
  assert.equal(state.binding(PERSON, selected)?.provider, replacement);
});

test("maker Work requires the current managed assignment and preserves an earlier grant", (t) => {
  const f = setup(t);
  const original = f.runtime.choice;
  f.runtime.choice = { ...original, revision: "different" };
  assert.throws(f.reach);
  assert.equal(f.state.binding(f.holder, "work"), undefined);
  f.runtime.choice = original;
  f.reach();
  const prior = f.state.binding(f.holder, "work");
  assert.equal(prior?.provider, f.agent);
  assert.equal(prior?.export, "tools");
  f.rows.delete(f.agent);
  assert.throws(f.reach);
  assert.deepEqual(f.state.binding(f.holder, "work"), prior);
});

for (const held of ["other actor", "unused preparation", "replaced channel"] as const) {
  test(`Work authority stays with its own handoff after ${held}`, (t) => {
    const f = setup(t);
    const choice = f.runtime.choice;
    const authority =
      held === "other actor" ? f.second() : held === "unused preparation" ? f.unused : f.authority;
    assert.deepEqual(f.authority.offer(f.agent)?.choice, choice);
    f.notify();
    assert.equal(f.placed.mock.callCount(), 1);
    if (held === "replaced channel") f.replace();
    const grants = f.state.bindings(f.agent);
    assert.throws(() => authority.reachWork(f.agent, choice, f.holder, "work"));
    assert.equal(authority.offer(f.agent), undefined);
    let saved = false;
    assert.throws(() =>
      authority.withWork(f.agent, choice, () => {
        saved = true;
      }),
    );
    assert(!saved);
    assert.deepEqual(f.state.bindings(f.agent), grants);
    f.notify();
    assert.equal(f.placed.mock.callCount(), held === "replaced channel" ? 1 : 2);
    if (held !== "replaced channel") {
      f.reach();
      assert.equal(f.state.binding(f.holder, "work")?.provider, f.agent);
    }
  });
}
