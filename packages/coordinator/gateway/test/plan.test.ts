import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import type { Hub } from "@agentorg/hub";
import { llmSession, providerLogin } from "@agentorg/interfaces";
import { describeInterface, type ExposedSlot } from "@agentorg/sdk";
import { catalog } from "../src/catalog.js";
import { SignIn } from "../src/signin.ts";

test("an owner handoff and the browser session it opens share one revocable lifetime", () => {
  const owner = "owner";
  let active = true;
  const auth = new SignIn({ active: (id) => id === owner && active });
  const local = auth.redeem(auth.code());
  const session = auth.redeem(auth.code(owner));
  const waiting = auth.code(owner);
  assert.ok(auth.isSession(session));
  active = false;
  assert.ok(!auth.isSession(session));
  assert.equal(auth.redeem(waiting), undefined);
  assert.ok(auth.isSession(local));
});

test("a model slot alone does not make an actor an assigned agent", async () => {
  let lookedUp = false;
  const stop = () => () => {};
  const hub = {
    onConnected: stop,
    onDisconnected: stop,
    state: {
      onBindingAdded: stop,
      onBindingsRemoved: stop,
      resolveCall: () => {
        lookedUp = true;
      },
    },
  } as unknown as Hub;
  const routes = catalog(hub, { exposed: () => [], onExposed: stop }, () => ({
    current: () => true,
    assigned: () => false,
    leaseExecutor: () => undefined,
    ready: async () => true,
    register: async () => {},
  }));
  await assert.rejects(routes.forOwner()("status", { agent: "executor" }));
  assert.equal(lookedUp, false);
  routes.close();
});

function fixture() {
  let attempt = "";
  let calls = 0;
  const off = () => () => {};
  let lost = (_actor: string) => {};
  const plan = describeInterface(providerLogin);
  const model = describeInterface(llmSession);
  const slot = {
    slot: "access",
    provider: { actor: "session", export: "plan" },
    described: plan,
    on: off,
    call: {
      start: async () => {
        attempt = randomUUID();
        return { attempt };
      },
      status: async () => (attempt ? { state: "pending", attempt } : { state: "signed_in" }),
      cancel: async (input: { attempt: string }) => {
        calls++;
        if (attempt !== input.attempt) throw new Error("stale");
        attempt = "";
        return {};
      },
    },
  } as unknown as ExposedSlot;
  const hub = {
    connected: () => true,
    onConnected: off,
    onDisconnected: (listener: typeof lost) => {
      lost = listener;
      return () => {};
    },
    state: {
      onBindingAdded: off,
      onBindingsRemoved: off,
      binding: () => ({ exposed: true, provider: "session", export: "plan" }),
      declaration: () => ({ iface: plan }),
      resolveCall: () => ({ binding: { provider: "session" }, target: { iface: model } }),
    },
  } as unknown as Hub;
  const routes = catalog(hub, { exposed: () => [slot], onExposed: off }, () => ({
    current: () => true,
    assigned: () => true,
    leaseExecutor: () => undefined,
    ready: async () => true,
    register: async () => {},
  }));
  return {
    ...routes,
    id: () => attempt,
    calls: () => calls,
    disconnect: () => lost("session"),
  };
}

const target = { choice: { executor: "runner", revision: "first" } };

test("only the initiating owner and exact selection can cancel a pending plan", async (t) => {
  const f = fixture();
  t.after(f.close);
  const owner = f.forOwner();
  const other = f.forOwner();
  await owner("start", target);
  const attempt = f.id();
  const pending = { state: "pending" };
  assert.deepEqual(await owner("status", target), { ...pending, attempt });
  assert.deepEqual(await other("status", target), pending);
  await assert.rejects(other("cancel", { ...target, attempt }));
  for (const wrong of [
    { agent: "runner" },
    { choice: { ...target.choice, revision: "different" } },
    { choice: { ...target.choice, executor: "sibling" } },
  ]) {
    assert.deepEqual(await owner("status", wrong), pending);
    await assert.rejects(owner("cancel", { ...wrong, attempt }));
  }
  assert.equal(f.calls(), 0);
  await owner("cancel", { ...target, attempt });
  assert.equal(f.calls(), 1);
});

test("a stale button or a lost provider cannot cancel a later attempt", async (t) => {
  const f = fixture();
  t.after(f.close);
  const owner = f.forOwner();
  const agent = { agent: "assistant" };
  await owner("start", agent);
  const first = { ...agent, attempt: f.id() };
  await owner("cancel", first);
  await owner("start", agent);
  await assert.rejects(owner("cancel", first));
  const last = { ...agent, attempt: f.id() };
  f.disconnect();
  await assert.rejects(owner("cancel", last));
  assert.deepEqual(await owner("status", agent), { state: "pending" });
  assert.equal(f.calls(), 1);
});
