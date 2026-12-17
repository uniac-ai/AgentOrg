import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { HUB, HubActor, HubState, PERSON } from "@agentorg/hub";
import { tools } from "@agentorg/interfaces";
import { describeInterface } from "@agentorg/sdk";
import type { PersonSide } from "../src/api.js";
import { dashboard } from "../src/dashboard.js";

function fixture(t: test.TestContext) {
  const home = mkdtempSync(join(tmpdir(), "dashboard-"));
  const state = HubState.open(home);
  t.after(() => {
    state.close();
    rmSync(home, { recursive: true, force: true });
  });
  const actor = new HubActor(state, () => false);
  const person: PersonSide = {
    call: (slot, method, input) =>
      actor.call(state.binding(PERSON, slot)?.export ?? slot, method, PERSON, input),
    subscribe: (slot, event, emit) => actor.subscribe(slot, event, { caller: PERSON, emit }),
  };
  const root = state.createStagedActor(PERSON, { name: "Root", initialize: false }, (fresh) => {
    state.reserveActorRoot(PERSON, fresh.actorId);
  }).actorId;
  const child = state.createChildActor(PERSON, root, { name: "Child" }).actorId;
  const other = state.createActor(PERSON, { name: "Other" }).actorId;
  state.declareExternal(child, { slots: {}, exports: { tools: describeInterface(tools) } });
  state.expose(PERSON, { to: other, provider: child, export: "tools", as: "files" });
  state.expose(PERSON, { to: PERSON, provider: HUB, export: "actors", as: "alsoActors" });
  return { state, actor, root, child, other, person, view: dashboard(state, person) };
}

test("browser Hub views exclude scoped rows and preserve ordinary rows and audit cursor", async (t) => {
  const { state, root, child, other, person, view } = fixture(t);
  for (const slot of ["actors", "alsoActors", "bindings", "exports", "audit"]) {
    const raw = await person.call(slot, "list", {});
    const reply = await view.call(slot, "list", {});
    assert.ok(JSON.stringify(raw).includes(child));
    for (const id of [child, root]) assert.ok(!JSON.stringify(reply).includes(id));
    if (slot === "actors") assert.ok(JSON.stringify(reply).includes(other));
    if (slot === "audit") assert.equal((reply as { next: number }).next, state.audit().next);
  }
  state.closeActorFamily(PERSON, root);
  for (const slot of ["actors", "audit"])
    assert.ok(!JSON.stringify(await view.call(slot, "list", {})).includes(child));
});

test("browser events and direct or indirect calls cannot reach a scoped child", async (t) => {
  const { state, actor, child, other, view } = fixture(t);
  const seen: unknown[] = [];
  for (const slot of ["actors", "exports", "audit"])
    view.subscribe(
      slot,
      slot === "audit" ? "appended" : "changed",
      (event) => seen.push(event),
      () => {},
    );
  for (const id of [child, other]) {
    actor.actorChanged(id);
    actor.exportsChanged(id);
  }
  for (const row of state.audit().entries) actor.audited(row);
  assert.ok(!JSON.stringify(seen).includes(child));
  assert.ok(JSON.stringify(seen).includes(other));
  for (const [slot, method, input] of [
    ["actors", "get", { actorId: child }],
    ["alsoActors", "close", { actorId: child }],
    ["grants", "unexpose", { to: other, slot: "files" }],
    [
      "actors",
      "create",
      { name: "Copy", bindings: [{ slot: "files", provider: child, export: "tools" }] },
    ],
  ] as const)
    await assert.rejects(view.call(slot, method, input), { code: "forbidden" });
  assert.ok(state.binding(other, "files"));
  assert.ok(await view.call("actors", "get", { actorId: other }));
});

test("the owner catalog asks the current role for one exact agent and offers nothing without it", async (t) => {
  const { state, person, other } = fixture(t);
  let available = true;
  const folders = [{ provider: "choice", name: "Desktop" }];
  const view = dashboard(state, person, () =>
    available
      ? {
          prepare() {},
          register() {},
          ready: () => true,
          setup(agent) {
            assert.equal(agent, other);
            return { folders };
          },
        }
      : undefined,
  );
  const read = (input: unknown) => view.call("$catalog", "units", input);
  await assert.rejects(read({ agent: other, provider: "different" }));
  await assert.rejects(read({}));
  assert.deepEqual(await read({ agent: other }), { folders });
  available = false;
  assert.deepEqual(await read({ agent: other }), { folders: [] });
});
