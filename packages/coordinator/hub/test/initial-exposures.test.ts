import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { defineInterface, describeInterface } from "@agentorg/sdk";
import { HubState, PERSON } from "../src/state.ts";

const endpoint = describeInterface(
  defineInterface({ name: "notes", major: 1, kind: "rpc", methods: {} }),
);

const source = { name: "Source", initialize: true };
// @ts-expect-error Staging must finish before the actor is committed.
const _asyncStage: Parameters<HubState["createStagedActor"]>[2] = async () => undefined;

function fixture(t: test.TestContext) {
  const home = mkdtempSync(join(tmpdir(), "hub-initial-"));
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
  const to = state.createActor(PERSON, { name: "Reader" }).actorId;
  const makePeer = () => {
    const input = { name: "Peer", initialize: true };
    const peer = state.createStagedActor(PERSON, input, () => undefined).actorId;
    state.declareExternal(peer, { slots: {}, exports: { base: endpoint, extra: endpoint } });
    return peer;
  };
  const fresh = (peer = makePeer()) => {
    const provider = state.createStagedActor(PERSON, source, () => undefined).actorId;
    state.declareExternal(provider, {
      slots: { input: endpoint },
      exports: { first: endpoint, second: endpoint },
    });
    return { provider, peer, to, exports: ["first", "second"] };
  };
  return { state, db, to, reopen, fresh, makePeer };
}

const unexpected = () => assert.fail("unexpected initialization");

test("a staged file surviving a failed save does not establish an identity", (t) => {
  const { state, db, fresh, reopen } = fixture(t);
  const before = state.actors();
  const audit = state.audit();
  let pending = "";
  assert.throws(
    () =>
      state.createStagedActor(PERSON, source, ({ actorId }) => {
        pending = actorId;
        assert.equal(db.prepare("SELECT id FROM actors WHERE id = ?").get(actorId), undefined);
        // Only a synthetic public ID is needed to model an interrupted file write.
        writeFileSync(join(state.home, actorId), actorId, { flag: "wx", mode: 0o600 });
        throw new Error("Save failed");
      }),
    /Save failed/,
  );
  assert.ok(pending);
  assert.throws(() => state.actor(pending), { code: "unknown" });
  assert.deepEqual(state.actors(), before);
  assert.deepEqual(state.audit(), audit);
  const next = reopen();
  const prior = readFileSync(join(next.home, pending), "utf8");
  const input = fresh();
  assert.notEqual(input.provider, prior);
  assert.equal(next.initializeExposures(PERSON, { ...input, provider: prior }, unexpected), false);
  assert.equal(
    next.initializeExposures(PERSON, input, () => undefined),
    true,
  );
});

test("ordinary and unarmed creation leave the schema alone and cannot authorize setup", (t) => {
  const { state, db, to, fresh } = fixture(t);
  const schema = () => db.prepare("SELECT type, name FROM sqlite_schema ORDER BY name").all();
  const before = schema();
  const version = db.prepare("PRAGMA user_version").get();
  assert.throws(() => state.createStagedActor(to, source, unexpected), { code: "forbidden" });
  const other = { name: "Other", initialize: false };
  const unarmed = state.createStagedActor(PERSON, other, () => undefined).actorId;
  const ordinary = { provider: to, peer: unarmed, to: PERSON, exports: ["base"] };
  assert.equal(state.initializeExposures(PERSON, ordinary, unexpected), false);
  assert.deepEqual(schema(), before);

  const input = fresh();
  assert.deepEqual(db.prepare("PRAGMA user_version").get(), version);
  for (const peer of [to, unarmed, input.provider, "act_0000000000000000"]) {
    assert.equal(state.initializeExposures(PERSON, { ...input, peer }, unexpected), false);
  }
  assert.equal(state.initializeExposures(PERSON, { ...input, provider: to }, unexpected), false);
  assert.equal(
    state.initializeExposures(PERSON, input, () => undefined),
    true,
  );
});

test("closing either pending actor denies setup", (t) => {
  const { state, fresh } = fixture(t);
  for (const role of ["provider", "peer"] as const) {
    const input = fresh();
    state.closeActor(PERSON, input[role]);
    assert.equal(state.initializeExposures(PERSON, input, unexpected), false);
  }
});

test("a failed COMMIT preserves one retry, a withdrawal never restores it", (t) => {
  const { state, db, fresh, reopen } = fixture(t);
  const input = fresh();
  const { provider, peer, to } = input;
  const before = state.bindings();
  const audit = state.audit();
  const notices: string[] = [];
  state.onBindingAdded((b) => notices.push(b.slot));
  // A deferred foreign key fails at COMMIT, after the synchronous callback has returned.
  db.exec(`CREATE TABLE commit_fault (
             actor TEXT REFERENCES actors(id) DEFERRABLE INITIALLY DEFERRED);
           CREATE TRIGGER fail_commit AFTER INSERT ON bindings BEGIN
             INSERT INTO commit_fault VALUES ('missing');
           END;`);
  let applied = 0;
  const apply =
    (hub: HubState) =>
    (slots: readonly string[]): undefined => {
      assert.deepEqual(slots, ["source_first", "source_second"]);
      hub.bind(PERSON, { consumer: provider, slot: "input", provider: peer, export: "base" });
      hub.expose(PERSON, { provider: peer, to: PERSON, export: "extra" });
      applied++;
    };
  assert.throws(() => state.initializeExposures(PERSON, input, apply(state)), /FOREIGN KEY/);
  assert.equal(applied, 1);
  assert.deepEqual(state.bindings(), before);
  assert.deepEqual(state.audit(), audit);
  assert.deepEqual(notices, []);
  db.exec("DROP TRIGGER fail_commit; DROP TABLE commit_fault");

  const retry = reopen();
  assert.equal(retry.initializeExposures(PERSON, input, apply(retry)), true);
  assert.equal(applied, 2);
  assert.equal(retry.bindings().length, before.length + 4);
  const auditAfter = retry.audit();
  assert.equal(retry.initializeExposures(PERSON, input, unexpected), false);
  assert.deepEqual(retry.audit(), auditAfter);
  retry.unexpose(PERSON, to, "source_first");
  const later = reopen();
  assert.equal(later.initializeExposures(PERSON, input, unexpected), false);
  assert.equal(later.binding(to, "source_first"), undefined);
  assert.equal(later.binding(to, "source_second")?.provider, provider);
});

test("a peer grant withdrawn before the other actor exists still spends the right", (t) => {
  const { state, fresh, makePeer, reopen } = fixture(t);
  const peer = makePeer();
  const { slot } = state.expose(PERSON, { provider: peer, to: PERSON, export: "extra" });
  state.unexpose(PERSON, PERSON, slot);
  const input = fresh(peer);
  assert.equal(reopen().initializeExposures(PERSON, input, unexpected), false);
});

test("a separate binding to a pending consumer spends its right on commit", (t) => {
  const { state, fresh, to } = fixture(t);
  const input = fresh();
  state.declareExternal(to, { slots: {}, exports: { base: endpoint } });
  state.bind(PERSON, { consumer: input.provider, slot: "input", provider: to, export: "base" });
  state.unbind(PERSON, input.provider, "input");
  assert.equal(state.initializeExposures(PERSON, input, unexpected), false);
});
