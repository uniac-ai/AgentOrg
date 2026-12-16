import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { defineInterface, describeInterface } from "@agentorg/sdk";
import { HUB, HubState, PERSON } from "../src/state.ts";

function fixture(t: test.TestContext) {
  const home = mkdtempSync(join(tmpdir(), "hub-family-"));
  let state = HubState.open(home);
  const db = new DatabaseSync(join(home, "hub.db"));
  t.after(() => {
    db.close();
    state.close();
    rmSync(home, { recursive: true, force: true });
  });
  const reopen = () => {
    state.close();
    state = HubState.open(home);
    return state;
  };
  const root = (key: string, initialize = false) =>
    state.createStagedActor(PERSON, { name: "Root", initialize }, ({ actorId }) => {
      state.reserveActorRoot(PERSON, actorId, key);
    }).actorId;
  const child = (parent: string) => state.createChildActor(PERSON, parent, { name: "Child" });
  return { state, db, root, child, reopen };
}

test("only a fresh staged actor can reserve a permanent root", (t) => {
  const { state, root, child, reopen } = fixture(t);
  const prior = state.createActor(PERSON, { name: "Prior" }).actorId;
  assert.equal(state.actorRoot(prior), undefined);
  assert.equal(state.reservedActor("first"), undefined);
  assert.throws(() => state.reserveActorRoot(PERSON, prior));
  assert.throws(() => child(prior));
  const before = state.actors();
  assert.throws(() =>
    state.createStagedActor(PERSON, { name: "Root", initialize: false }, ({ actorId }) => {
      state.reserveActorRoot(PERSON, actorId, "first");
      throw new Error("stage failed");
    }),
  );
  assert.deepEqual(state.actors(), before);
  const parent = root("first");
  const own = child(parent).actorId;
  assert.equal(state.actorRoot(parent), parent);
  assert.equal(state.isChildActor(parent, parent), false);
  assert.ok(state.isChildActor(parent, own));
  assert.deepEqual(state.bindings(own), []);
  assert.throws(() => child(own));
  assert.throws(() => state.createChildActor(parent, parent, { name: "Other" }));
  assert.throws(() => state.closeActorFamily(PERSON, own));
  assert.throws(() => state.closeActorFamily(prior, parent));
  const again = reopen();
  assert.equal(again.reservedActor("first"), parent);
  assert.ok(again.isChildActor(parent, own));
  again.closeActor(PERSON, parent);
  assert.equal(again.actor(own).state, "closed");
  assert.equal(again.isChildActor(parent, own), false);
  assert.equal(again.actorRoot(own), parent);
  assert.equal(again.reservedActor("first"), parent);
  assert.throws(() => root("first"));
  assert.throws(() => child(parent));
});

test("a family cannot acquire direct Hub privileges or pass initial grants to a child", (t) => {
  const { state, root, child } = fixture(t);
  const parent = root("first");
  const forged = {
    name: "Bound",
    bindings: [{ slot: "actors", provider: HUB, export: "actors" }],
  };
  assert.throws(() => state.createChildActor(PERSON, parent, forged));
  for (const actor of [parent, child(parent).actorId])
    assert.throws(() => state.expose(PERSON, { provider: HUB, export: "actors", to: actor }));
});

test("a failed child link rolls back issuance and every notification", (t) => {
  const { state, root, child, db } = fixture(t);
  const parent = root("first");
  const before = state.actors();
  const audit = state.audit();
  db.exec(`CREATE TRIGGER reject_child BEFORE INSERT ON actor_families
    BEGIN SELECT RAISE(ABORT, 'link failed'); END;`);
  assert.throws(() => child(parent), /link failed/);
  assert.deepEqual(state.actors(), before);
  assert.deepEqual(state.audit(), audit);
});

test("a reserved root can spend an explicit right once across restart and rollback", (t) => {
  const { state, root, reopen } = fixture(t);
  const provider = root("armed", true);
  const to = state.createActor(PERSON, { name: "Reader" }).actorId;
  const endpoint = describeInterface(
    defineInterface({ name: "notes", major: 1, kind: "rpc", methods: {} }),
  );
  const declare = (actor: string) =>
    state.declareExternal(actor, { slots: {}, exports: { first: endpoint, second: endpoint } });
  const input = { provider, to, exports: ["first", "second"] };
  const unarmed = root("unarmed");
  const prior = state.createStagedActor(
    PERSON,
    { name: "Prior", initialize: true },
    () => undefined,
  );
  for (const actor of [prior.actorId, unarmed, provider]) declare(actor);
  const grant = (actor: string) =>
    state.initializeActorExposures(PERSON, { ...input, provider: actor }, () => undefined);
  assert.equal(grant(unarmed), false);
  assert.equal(grant(prior.actorId), false);
  const spent = root("spent", true);
  declare(spent);
  const { slot } = state.expose(PERSON, { provider: spent, to, export: "first" });
  state.unexpose(PERSON, to, slot);
  assert.equal(grant(spent), false);
  const current = reopen();
  assert.throws(
    () =>
      current.initializeActorExposures(PERSON, input, () => {
        throw new Error("installation failed");
      }),
    /installation failed/,
  );
  assert.deepEqual(current.bindings(provider), []);
  assert.equal(
    current.initializeActorExposures(PERSON, input, () => undefined),
    true,
  );
  assert.equal(current.bindings(provider).length, 2);
  for (const row of current.bindings(provider)) current.unexpose(PERSON, to, row.slot);
  assert.equal(
    current.initializeActorExposures(PERSON, input, () => undefined),
    false,
  );
  assert.deepEqual(current.bindings(provider), []);
});

test("ending an attempt closes its children while preserving the registered root", (t) => {
  const { state, root, child } = fixture(t);
  const parent = root("first");
  const old = child(parent);
  const sibling = child(root("second"));
  state.closeActorChildren(PERSON, parent);
  assert.equal(state.authenticate(old.actorId, old.credential), false);
  assert.equal(state.actor(parent).state, "created");
  assert.ok(state.authenticate(sibling.actorId, sibling.credential));
  assert.ok(state.isChildActor(parent, child(parent).actorId));
});

test("family retirement is atomic, including routes, child credentials and channel closure", (t) => {
  const { state, root, child, db } = fixture(t);
  const parent = root("first");
  const children = [child(parent), child(parent)];
  const sibling = child(root("second"));
  const all = [parent, ...children.map(({ actorId }) => actorId)];
  const endpoint = describeInterface(
    defineInterface({ name: "notes", major: 1, kind: "rpc", methods: {} }),
  );
  for (const id of [...all, sibling.actorId]) {
    state.declareExternal(id, { slots: {}, exports: { notes: endpoint } });
    state.expose(PERSON, { provider: id, export: "notes", to: PERSON });
  }
  const closed: string[] = [];
  state.onActorClosed((id) => {
    if (all.every((actor) => state.actor(actor).state === "closed")) closed.push(id);
  });
  db.exec(`CREATE TRIGGER reject_close BEFORE UPDATE OF state ON actors
    WHEN (SELECT count(*) FROM actors WHERE state = 'closed') > 0
    BEGIN SELECT RAISE(ABORT, 'close failed'); END;`);
  assert.throws(() => state.closeActorFamily(PERSON, parent), /close failed/);
  assert.deepEqual(closed, []);
  for (const id of all) {
    assert.equal(state.actor(id).state, "created");
    assert.equal(state.bindings(id).length, 1);
  }
  db.exec("DROP TRIGGER reject_close");
  state.closeActorFamily(PERSON, parent);
  state.closeActorFamily(PERSON, parent);
  assert.deepEqual(closed.sort(), all.sort());
  for (const { actorId, credential } of children) {
    assert.equal(state.authenticate(actorId, credential), false);
    assert.equal(state.bindings(actorId).length, 0);
  }
  assert.ok(state.authenticate(sibling.actorId, sibling.credential));
  assert.equal(state.bindings(sibling.actorId).length, 1);
});
