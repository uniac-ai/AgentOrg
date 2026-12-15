// Genuine Hub transactions, with inert committed records and no channels.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { type Hub, HubState } from "@agentorg/hub";
import { agentControl, capability, HUB, PERSON, tools } from "@agentorg/interfaces";
import { describeInterface } from "@agentorg/sdk";
import type { Executors } from "../src/executors.ts";
import { managedAgents } from "../src/managed.ts";

function setup(t: test.TestContext, withTools = true) {
  const root = mkdtempSync(join(tmpdir(), "work-bindings-"));
  const state = HubState.open(root);
  const provider = state.createActor(PERSON, { name: "Placement" }).actorId;
  const manager = state.createActor(PERSON, {
    name: "Manager",
    bindings: ["grants", "bindings"].map((slot) => ({ slot, provider: HUB, export: slot })),
  }).actorId;
  const agent = state.createActor(PERSON, { name: "Helper" }).actorId;
  state.declareExternal(provider, {
    slots: {},
    exports: { provider: describeInterface(agentControl) },
  });
  state.expose(PERSON, { provider, to: manager, export: "provider" });
  state.declareExternal(agent, {
    slots: {},
    exports: {
      capability: describeInterface(capability),
      ...(withTools ? { tools: describeInterface(tools) } : {}),
    },
  });
  const hub = { state, connected: () => true, onDisconnected: () => () => {} } as unknown as Hub;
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
  access.authority.reconcile(manager, new Map([[agent, row.creatable]]));
  t.after(() => {
    access.close();
    state.close();
    rmSync(root, { recursive: true, force: true });
  });
  const run = (apply: (slots: readonly string[]) => undefined) =>
    access.authority.withWork(agent, choice, apply);
  return { state, agent, row, rows, runtime, run };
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
