import assert from "node:assert/strict";
import test from "node:test";
import { capabilityProvider, PERSON, unitProvider } from "@agentorg/interfaces";
import { type DescribedInterface, describeInterface } from "@agentorg/sdk";
import { registerComputer } from "../src/computer.ts";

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
