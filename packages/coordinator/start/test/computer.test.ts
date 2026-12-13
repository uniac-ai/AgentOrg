import assert from "node:assert/strict";
import test from "node:test";
import type { BindingRecord, Hub } from "@agentorg/hub";
import { capabilityProvider, PERSON, unitProvider } from "@agentorg/interfaces";
import { type DescribedInterface, describeInterface } from "@agentorg/sdk";
import { computerReady, registerComputer } from "../src/computer.ts";

// Only the local registration boundary. No provider or Hub process is needed.
function fixture() {
  const declarations = new Map<string, DescribedInterface>([
    ["provider", describeInterface(unitProvider)],
    ["capabilities", describeInterface(capabilityProvider)],
  ]);
  const pairs: unknown[] = [];
  const hub: Parameters<typeof registerComputer>[0] = {
    connected: (id) => id === "computer",
    state: {
      declaration(actor, side, name) {
        assert.equal(actor, "computer");
        assert.equal(side, "export");
        const iface = declarations.get(name);
        return iface && { actor, side, name, iface, dynamic: false };
      },
      exposePair(caller, input) {
        pairs.push({ caller, ...input });
      },
    },
  };
  return { hub, declarations, pairs };
}

test("registration requires a connected computer and a management ID", () => {
  const { hub, pairs } = fixture();
  assert.throws(() => registerComputer(hub, "offline", "management"), { code: "not_connected" });
  assert.throws(() => registerComputer(hub, "computer", ""), { code: "not_connected" });
  assert.deepEqual(pairs, []);
});

test("computer readiness reads only management's live, compatible pair without repairing it", () => {
  const { hub, declarations, pairs } = fixture();
  const connected = new Set(["management", "computer"]);
  const bindings: BindingRecord[] = [];
  const owner = {
    connected: (actor: string) => connected.has(actor),
    state: { ...hub.state, bindings: () => bindings },
  } as Hub;
  const ready = () => computerReady(owner, "computer", "management");
  assert(!ready());
  for (const [name, iface] of declarations)
    bindings.push({
      consumer: "management",
      provider: "computer",
      slot: name,
      export: name,
      interface: iface.id,
      exposed: true,
      madeBy: PERSON,
      at: "now",
    });
  assert(ready());
  for (const actor of ["management", "computer"]) {
    connected.delete(actor);
    assert(!ready());
    connected.add(actor);
  }
  for (const [index, route] of bindings.entries()) {
    for (const change of [
      { consumer: "agent" },
      { provider: "peer" },
      { export: "other" },
      { exposed: undefined },
      { mismatched: true as const },
    ]) {
      bindings[index] = { ...route, ...change };
      assert(!ready());
    }
    bindings[index] = route;
    const iface = declarations.get(route.export);
    assert(iface);
    declarations.set(route.export, { ...iface, hash: "different" });
    assert(!ready());
    declarations.set(route.export, iface);
    assert(ready());
  }
  bindings.pop();
  assert(!ready());
  assert.deepEqual(pairs, []);
});

for (const name of ["provider", "capabilities"]) {
  test(`registration checks the ${name} export, interface ID and hash before writing`, () => {
    const { hub, pairs, declarations } = fixture();
    const original = declarations.get(name);
    assert(original);
    const refuse = () =>
      assert.throws(() => registerComputer(hub, "computer", "management"), {
        code: "version_mismatch",
      });
    declarations.delete(name);
    refuse();
    declarations.set(name, { ...original, id: "other@1" });
    refuse();
    declarations.set(name, { ...original, hash: "different" });
    refuse();
    assert.deepEqual(pairs, []);
  });
}

test("a lost result leaves the pair alone until an explicit retry", () => {
  const { hub, pairs } = fixture();
  const pair = {
    caller: PERSON,
    provider: "computer",
    to: "management",
    exports: ["provider", "capabilities"],
  };
  const accept = hub.state.exposePair;
  const lost = new Error("Result lost");
  hub.state.exposePair = (caller, input) => {
    accept(caller, input);
    throw lost;
  };
  assert.throws(
    () => registerComputer(hub, "computer", "management"),
    (error) => error === lost,
  );
  assert.deepEqual(pairs, [pair]);

  hub.state.exposePair = accept;
  registerComputer(hub, "computer", "management");
  assert.deepEqual(pairs, [pair, pair]);
});
