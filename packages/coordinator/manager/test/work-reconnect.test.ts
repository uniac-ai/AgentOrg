// Exercise both reconnect handlers with durable slot names and an inert Hub.
// Placement's matching assignment checks are covered in start/test/managed-work.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { HubState } from "@agentorg/hub";
import { capability, chat, PERSON, tools } from "@agentorg/interfaces";
import { describeInterface } from "@agentorg/sdk";
import { createBuild, type PlacementAuthority } from "../src/build.ts";
import { createHubEnd } from "../src/hub.ts";

function setup(t: test.TestContext, maker = false) {
  const home = mkdtempSync(join(tmpdir(), "work-reconnect-"));
  const state = HubState.open(home);
  t.after(() => {
    state.close();
    rmSync(home, { recursive: true, force: true });
  });
  const agent = state.createActor(PERSON, { name: "Helper" }).actorId;
  const holder = maker ? state.createActor(PERSON, { name: "Maker" }).actorId : "";
  const declare = (operations: boolean) =>
    state.declareExternal(agent, {
      slots: {},
      exports: {
        capability: describeInterface(capability),
        ...(maker ? { chat: describeInterface(chat) } : {}),
        ...(operations ? { tools: describeInterface(tools) } : {}),
      },
    });
  declare(true);
  const choice = { executor: "worker", revision: "current" };
  const own = {
    id: "work",
    title: "Work",
    views: [{ id: "activity", place: "column", kind: "activity", operation: "work", slot: "work" }],
  };
  const held = {
    ...own,
    actor: agent,
    from: agent,
    retained: true,
    person: { capability: "former", operations: { work: "former_tools" } },
  };
  const record = {
    provider: "maker",
    creatable: "assistant",
    units: [],
    mounted: [],
    capabilities: [held],
    chat: "chat",
    ...(maker ? { parent: { agent: holder } } : {}),
  };
  const flags = { available: true, failSave: false };
  const authority = {
    provider: "maker",
    offer: () => (flags.available ? { id: "assistant", choice, capability: own } : undefined),
    reachWork: ((provider, selected, to, as) => {
      assert.equal(selected, choice);
      assert.equal(to, holder);
      state.expose(PERSON, { provider, to, export: "tools", as });
    }) satisfies PlacementAuthority["reachWork"],
    withWork: ((provider, selected, apply) => {
      assert.equal(selected, choice);
      state.withExposures(
        PERSON,
        { provider, to: PERSON, exports: ["capability", "tools"] },
        apply,
      );
    }) satisfies PlacementAuthority["withWork"],
  };
  let saves = 0;
  const common = {
    self: "manager",
    records: {
      agents: {
        [agent]: record,
        ...(maker
          ? {
              [holder]: {
                units: [],
                mounted: [{ capability: "control", arguments: { agents: "own" } }],
              },
            }
          : {}),
      },
    },
    save() {
      if (flags.failSave) throw new Error("save refused");
      saves++;
    },
    log: { warn() {} },
  };
  const ordinary: string[] = [];
  const hub = createHubEnd({
    ...common,
    managedProvider: authority.provider,
    hub: {
      actors: { get: async () => ({ connected: true }) },
      grants: {
        async expose(input: Parameters<HubState["expose"]>[1]) {
          ordinary.push(input.export);
          return state.expose(PERSON, input);
        },
      },
    },
  } as never);
  const build = createBuild({ ...common, authority, hub, agentEnd: {} } as never);
  const reconnect = () => Promise.all([build.holdOwns(agent, true), hub.reachHeld(agent)]);
  return {
    state,
    agent,
    holder,
    declare,
    record,
    held,
    flags,
    ordinary,
    hub,
    build,
    reconnect,
    saves: () => saves,
  };
}

for (const failure of ["offline", "second exposure", "save"] as const) {
  test(`previous managed Work stays intact on ${failure} failure and repairs once`, async (t) => {
    const f = setup(t);
    if (failure === "offline") f.flags.available = false;
    if (failure === "second exposure") f.declare(false);
    if (failure === "save") f.flags.failSave = true;
    const before = structuredClone(f.record);
    const grants = f.state.bindings(PERSON);
    await f.reconnect();
    assert.deepEqual(f.ordinary, []);
    assert.deepEqual(f.state.bindings(PERSON), grants);
    assert.deepEqual(f.record, before);
    assert.equal(f.saves(), 0);

    f.flags.available = true;
    f.flags.failSave = false;
    f.declare(true);
    await f.reconnect();
    await f.reconnect();
    assert.equal(f.saves(), 1);
    assert.equal(f.record.capabilities.length, 1);
    const current = f.record.capabilities[0];
    assert(current?.retained);
    const bindings = f.state.bindings(f.agent);
    assert.equal(bindings.length, 2);
    assert.equal(bindings.find((b) => b.export === "capability")?.slot, current.person.capability);
    assert.equal(bindings.find((b) => b.export === "tools")?.slot, current.person.operations.work);
    assert.deepEqual(f.ordinary, []);
  });
}

test("an offer notice alone cannot repair prior Work, but an accepted placement can", async (t) => {
  const f = setup(t);
  f.flags.available = false;
  await f.reconnect();
  f.flags.available = true;
  await f.build.holdOwns();
  assert.equal(f.state.bindings(f.agent).length, 0);
  f.build.assignmentReady(f.agent);
  await f.build.serial(f.agent, () => {});
  assert.equal(f.saves(), 1);
  assert.equal(f.state.bindings(f.agent).length, 2);
  assert.deepEqual(f.ordinary, []);
});

test("direct self-views and unrelated units retain ordinary slot repair", async (t) => {
  const f = setup(t);
  f.record.provider = "another";
  await f.hub.reachHeld(f.agent);
  assert.deepEqual(f.ordinary, ["capability", "tools"]);
  f.record.provider = "maker";
  f.held.from = "unit";
  await f.hub.reachHeld();
  assert.deepEqual(f.ordinary, ["capability", "tools", "capability"]);
});

test("a maker reaches managed Work only after the child's accepted assignment", async (t) => {
  const f = setup(t, true);
  const work = () => f.state.binding(f.holder, `work_${f.agent}`);
  f.flags.available = false;
  await f.build.reachAgents();
  assert.equal(work(), undefined);
  assert.deepEqual(f.ordinary, ["chat"]);
  f.flags.available = true;
  await f.build.assignmentReady(f.agent);
  assert.equal(work()?.provider, f.agent);
  assert.equal(work()?.export, "tools");
  assert.deepEqual(f.ordinary, ["chat"]);
  const existing = work();
  f.flags.available = false;
  await f.build.reachAgents();
  assert.deepEqual(work(), existing);
});
