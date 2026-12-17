import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { defineInterface, describeInterface } from "@agentorg/sdk";
import { HubState, PERSON } from "../src/state.ts";

const endpoint = describeInterface(
  defineInterface({ name: "notes", major: 1, kind: "rpc", methods: {} }),
);

// @ts-expect-error An asynchronous save could fail after the Hub has committed.
const _asyncSave: Parameters<HubState["withExposures"]>[2] = async () => undefined;

function fixture(t: test.TestContext) {
  const home = mkdtempSync(join(tmpdir(), "hub-exposures-"));
  const notices: string[] = [];
  const state = HubState.open(home, {
    bound: (b) => notices.push(b.slot),
    unbound: () => notices.push("removed"),
    audited: (entry) => notices.push(entry.kind),
  });
  t.after(() => {
    state.close();
    rmSync(home, { recursive: true, force: true });
  });
  const provider = state.createActor(PERSON, { name: "Source" }).actorId;
  state.declareExternal(provider, { slots: {}, exports: { first: endpoint, second: endpoint } });
  const input = { provider, to: PERSON, exports: ["first", "second"] };
  state.expose(PERSON, { provider, to: PERSON, export: "first", as: "kept" });
  notices.length = 0;
  const before = state.bindings(PERSON);
  const audit = state.audit();
  function unchanged() {
    assert.deepEqual(state.bindings(PERSON), before);
    assert.equal(state.declaration(PERSON, "slot", "source_second"), undefined);
    assert.deepEqual(state.audit(), audit);
    assert.deepEqual(notices, []);
  }
  return { state, input, notices, unchanged };
}

test("apply receives the actual slots in export order before publication", (t) => {
  const { state, input, notices } = fixture(t);
  const request = { ...input, exports: ["second", "first", "second"] };
  const calls: string[][] = [];
  state.withExposures(PERSON, request, (slots) => {
    assert.deepEqual(notices, []);
    assert.equal(state.binding(PERSON, "source_second")?.export, "second");
    calls.push([...slots]);
  });
  assert.deepEqual(calls, [["source_second", "kept", "source_second"]]);
  assert.deepEqual(notices, ["bind", "source_second", "expose"]);
  notices.length = 0;
  state.withExposures(PERSON, request, (slots) => {
    calls.push([...slots]);
  });
  assert.deepEqual(calls[1], calls[0]);
  assert.deepEqual(notices, []);
});

test("a failed save leaves prior grants intact and cannot undo a later same-name grant", (t) => {
  const { state, input, unchanged } = fixture(t);
  const save = () => {
    throw new Error("Save failed");
  };
  assert.throws(() => state.withExposures(PERSON, input, save), /Save failed/);
  unchanged();
  const other = state.createActor(PERSON, { name: "Other" }).actorId;
  state.declareExternal(other, { slots: {}, exports: { second: endpoint } });
  state.expose(PERSON, { provider: other, to: PERSON, export: "second", as: "source_second" });
  state.withExposures(PERSON, input, (slots) => {
    assert.deepEqual(slots, ["kept", "source_second_2"]);
  });
  assert.equal(state.binding(PERSON, "source_second")?.provider, other);
});

test("refusing a later export skips apply and aborts the whole attempt", (t) => {
  const { state, input, unchanged } = fixture(t);
  const request = { ...input, exports: ["second", "absent"] };
  const apply = () => assert.fail("unexpected apply");
  assert.throws(() => state.withExposures(PERSON, request, apply), { code: "unknown" });
  assert.throws(() => state.withExposures(input.provider, input, apply), { code: "forbidden" });
  unchanged();
});

test("catching a nested attempt cannot keep its partial grants", (t) => {
  const { state, input, unchanged } = fixture(t);
  const nested = { ...input, exports: ["second", "absent"] as const };
  state.withExposures(PERSON, { ...input, exports: ["first"] }, () => {
    assert.throws(() => state.exposePair(PERSON, nested));
  });
  unchanged();
});
