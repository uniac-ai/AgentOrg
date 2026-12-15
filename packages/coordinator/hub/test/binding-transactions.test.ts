import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { defineInterface, describeInterface } from "@agentorg/sdk";
import { type BindingRecord, HubState, PERSON, type StateEvents } from "../src/state.ts";

const endpoint = describeInterface(
  defineInterface({ name: "notes", major: 1, kind: "rpc", methods: {} }),
);

function fixture(t: test.TestContext, events: StateEvents = {}) {
  const home = mkdtempSync(join(tmpdir(), "hub-bindings-"));
  const state = HubState.open(home, events);
  t.after(() => {
    state.close();
    rmSync(home, { recursive: true, force: true });
  });
  const provider = state.createActor(PERSON, { name: "Source" }).actorId;
  const to = state.createActor(PERSON, { name: "Reader" }).actorId;
  state.declareExternal(provider, { slots: {}, exports: { first: endpoint, second: endpoint } });
  return { state, pair: { provider, to, exports: ["first", "second"] as const } };
}

test("refusing the second exposure rolls back declarations, grants, audit and notices", (t) => {
  const notices: string[] = [];
  const { state, pair } = fixture(t, {
    bound: (b) => notices.push(b.slot),
    unbound: () => notices.push("removed"),
    audited: (entry) => notices.push(entry.kind),
  });
  const { provider, to } = pair;
  // The reader holds both ends for the first export only, through a declared slot.
  state.declareExternal(to, { slots: { held: endpoint }, exports: {} });
  state.bind(PERSON, { consumer: to, slot: "held", provider, export: "first" });
  const before = state.bindings(to);
  const audit = state.audit();
  notices.length = 0;
  const stop = state.onBindingAdded(() => notices.push("added"));

  assert.throws(() => state.exposePair(to, pair), { code: "forbidden", message: /second/ });
  stop();
  assert.equal(state.slotCount(to), 1);
  assert.deepEqual(state.bindings(to), before);
  assert.deepEqual(state.audit(), audit);
  assert.deepEqual(notices, []);
});

test("a person's exposure survives an identical static declaration", (t) => {
  const { state, pair } = fixture(t);
  const notices: string[] = [];
  const stop = state.onBindingAdded((binding) => notices.push(binding.slot));
  state.expose(PERSON, { to: PERSON, provider: pair.provider, export: "first", as: "shared" });
  stop();
  const before = state.binding(PERSON, "shared");
  assert(before?.exposed);
  assert.throws(() => state.declareExternal(PERSON, { slots: { shared: endpoint }, exports: {} }), {
    code: "conflict",
  });
  assert.deepEqual(state.binding(PERSON, "shared"), before);
  assert.deepEqual(notices, ["shared"]);
});

test("a static person slot keeps its grant while both sides upgrade", (t) => {
  const { state, pair } = fixture(t);
  const next = describeInterface(
    defineInterface({ name: "notes", major: 2, kind: "rpc", methods: {} }),
  );
  state.declareExternal(PERSON, { slots: { fixed: endpoint }, exports: {} });
  state.bind(PERSON, { consumer: PERSON, slot: "fixed", provider: pair.provider, export: "first" });
  state.declareExternal(PERSON, { slots: { fixed: next }, exports: {} });
  assert.equal(state.binding(PERSON, "fixed")?.mismatched, true);
  state.declareExternal(pair.provider, { slots: {}, exports: { first: next } });
  const kept = state.binding(PERSON, "fixed");
  assert.equal(kept?.provider, pair.provider);
  assert.equal(kept?.mismatched, undefined);
});

test("both exposures are committed before the first notice and a retry adds nothing", (t) => {
  const counts: number[] = [];
  const { state, pair } = fixture(t, {
    bound: ({ consumer }) => {
      if (consumer !== PERSON) counts.push(Number(count.get(consumer)?.n));
    },
  });
  // A separate reader sees only committed rows.
  const reader = new DatabaseSync(join(state.home, "hub.db"), { readOnly: true });
  const count = reader.prepare("SELECT COUNT(*) AS n FROM bindings WHERE consumer = ?");
  try {
    state.exposePair(PERSON, pair);
    const both = state.bindings(pair.to);
    assert.deepEqual(
      both.map((b) => b.export),
      pair.exports,
    );
    const audit = state.audit();
    state.exposePair(PERSON, pair);
    assert.deepEqual(state.bindings(pair.to), both);
    assert.deepEqual(state.audit(), audit);
    assert.deepEqual(counts, [2, 2]);
  } finally {
    reader.close();
  }
});

test("a previous exposure survives a failed pair and keeps its slot on completion", (t) => {
  const { state, pair } = fixture(t);
  const { provider, to } = pair;
  state.expose(PERSON, { provider, to, export: "first", as: "kept" });
  const kept = state.binding(to, "kept");
  const audit = state.audit();
  assert.throws(() => state.exposePair(PERSON, { provider, to, exports: ["first", "absent"] }), {
    code: "unknown",
  });
  assert.deepEqual(state.bindings(to), [kept]);
  assert.deepEqual(state.audit(), audit);
  state.exposePair(PERSON, pair);
  assert.equal(state.slotCount(to), 2);
  assert.deepEqual(state.binding(to, "kept"), kept);
  assert.throws(() => state.exposePair(provider, pair), { code: "forbidden" });
});

test("only committed removals reach the router and independent listeners across slot reuse", (t) => {
  const seen: string[] = [];
  const {
    state,
    pair: { provider, to },
  } = fixture(t, {
    unbound: (rows) => seen.push(`router ${rows[0]?.export}`),
  });
  state.expose(PERSON, { provider, to, export: "first", as: "inbox" });
  state.onBindingsRemoved(() => {
    throw new Error("Listener failed");
  });
  const stop = state.onBindingsRemoved(() => {
    state.expose(PERSON, { provider, to, export: "second", as: "inbox" });
  });
  state.onBindingsRemoved((rows) => seen.push(`removed ${rows[0]?.export}`));

  // Redeclaring inbox drops its exposure before the invalid name aborts the transaction.
  assert.throws(
    () =>
      state.declareExternal(to, {
        slots: { inbox: endpoint, Bad: endpoint },
        exports: {},
      }),
    { code: "invalid" },
  );
  assert.deepEqual(seen, []);
  assert.equal(state.binding(to, "inbox")?.export, "first");

  state.unbind(PERSON, to, "inbox");
  assert.equal(state.binding(to, "inbox")?.export, "second");
  stop();
  state.unbind(PERSON, to, "inbox");
  assert.equal(state.binding(to, "inbox"), undefined);
  assert.deepEqual(seen, ["router first", "removed first", "router second", "removed second"]);
});

test("closing a provider delivers one batch including declared and exposed bindings", (t) => {
  const {
    state,
    pair: { provider, to },
  } = fixture(t);
  state.declareExternal(to, { slots: { inbox: endpoint }, exports: {} });
  state.bind(PERSON, { consumer: to, slot: "inbox", provider, export: "first" });
  state.expose(PERSON, { provider, to, export: "second" });
  const before = state.bindings(to);
  const batches: (readonly BindingRecord[])[] = [];
  state.onBindingsRemoved((rows) => batches.push(rows));
  state.closeActor(PERSON, provider);
  assert.equal(batches.length, 1);
  assert.deepEqual(new Set(batches[0]), new Set(before));
});

function boundSlots(t: test.TestContext) {
  const routed: BindingRecord[] = [];
  const removed: BindingRecord[] = [];
  const { state, pair } = fixture(t, { unbound: (rows) => routed.push(...rows) });
  const { provider, to } = pair;
  state.declareExternal(to, { slots: { fixed: endpoint, old: endpoint }, exports: {} });
  for (const slot of ["fixed", "old"])
    state.bind(PERSON, { consumer: to, slot, provider, export: "first" });
  state.expose(PERSON, { provider, to, export: "first", as: "shared" });
  // Keep one real mismatch alongside a matching slot and an exposure.
  const next = describeInterface(
    defineInterface({ name: "notes", major: 2, kind: "rpc", methods: {} }),
  );
  state.declareExternal(to, { slots: { fixed: endpoint, old: next }, exports: {} });
  assert.equal(state.binding(to, "old")?.mismatched, true);
  state.onBindingsRemoved((rows) => removed.push(...rows));
  return { state, provider, to, routed, removed, before: state.bindings(to) };
}

for (const side of ["slot", "export"]) {
  test(`dropping the ${side} reports the original binding records to both listeners`, (t) => {
    const { state, provider, to, routed, removed, before } = boundSlots(t);
    if (side === "slot") {
      state.declareExternal(to, { slots: { shared: endpoint }, exports: {} });
      assert.equal(state.declaration(to, "slot", "shared")?.dynamic, false);
      assert.equal(state.slotCount(to), 1);
    } else {
      state.declareExternal(provider, { slots: {}, exports: { second: endpoint } });
      assert.equal(state.declaration(to, "slot", "shared"), undefined);
      assert.equal(state.slotCount(to), 2);
    }
    assert.deepEqual(state.bindings(to), []);
    for (const rows of [routed, removed]) {
      assert.equal(rows.length, before.length);
      assert.deepEqual(new Set(rows), new Set(before));
    }
  });
}

test("an invalid export rolls back the preceding slot removals without notices", (t) => {
  const { state, to, routed, removed, before } = boundSlots(t);
  assert.throws(
    () => state.declareExternal(to, { slots: { shared: endpoint }, exports: { Bad: endpoint } }),
    { code: "invalid" },
  );
  assert.deepEqual(state.bindings(to), before);
  assert.deepEqual(routed, []);
  assert.deepEqual(removed, []);
});
