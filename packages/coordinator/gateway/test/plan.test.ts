import assert from "node:assert/strict";
import test from "node:test";
import type { Hub } from "@agentorg/hub";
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
  await assert.rejects(routes.call("status", { agent: "executor" }));
  assert.equal(lookedUp, false);
  routes.close();
});
