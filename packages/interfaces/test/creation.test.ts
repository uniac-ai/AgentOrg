import assert from "node:assert/strict";
import test from "node:test";
import * as api from "../src/index.ts";

const choice = { executor: "east", revision: "r1" };
const stack = { base: { provider: "coordinator", creatable: "assistant" }, units: [] };

test("allocation preserves the selected executor and rejects incomplete choices", () => {
  const { input } = api.agentControl.methods.allocate;
  const request = { creatable: "assistant", name: "Helper", answers: {} };
  const selected = { ...request, choice, plugins: ["memory"] };
  assert.deepEqual(input.parse(request), request);
  assert.deepEqual(input.parse(selected), selected);
  assert.equal(input.safeParse({ ...request, choice: { executor: "east" } }).success, false);
  assert.equal(input.safeParse({ ...selected, plugins: [""] }).success, false);
});

test("confirmation requires the original assignment and revision", () => {
  const { allocate, confirm } = api.agentControl.methods;
  const result = { agent: "one", chat: "chat", assignment: "first" };
  assert.deepEqual(allocate.output.parse(result), result);
  const receipt = { agent: result.agent, choice, assignment: result.assignment };
  assert.deepEqual(confirm.input.parse(receipt), receipt);
  assert.equal(confirm.input.safeParse({ agent: result.agent, choice }).success, false);
  const invalid = { ...receipt, choice: { ...choice, revision: "" } };
  assert.equal(confirm.input.safeParse(invalid).success, false);
});

test("only allocation accepts an optional provision for interrupted creation", () => {
  const { allocate, confirm } = api.agentControl.methods;
  const input = { creatable: "assistant", name: "Helper", answers: {}, provision: "setup" };
  assert.deepEqual(allocate.input.parse(input), input);
  for (const provision of ["", "x".repeat(129), 1]) {
    assert.equal(allocate.input.safeParse({ ...input, provision }).success, false);
  }
  assert.equal(allocate.input.safeParse({ ...input, extra: true }).success, false);
  const receipt = { agent: "one", choice, assignment: "first" };
  assert.equal(confirm.input.safeParse({ ...receipt, provision: input.provision }).success, false);
});

test("the catalog preserves distinct offers for the same runtime on two executors", () => {
  const definition = {
    id: "assistant",
    title: "Base",
    description: "",
    instructions: "",
    asks: [],
  };
  const offers = [
    { ...definition, choice },
    { ...definition, choice: { executor: "west", revision: "r2" }, instructions: "Second" },
  ];
  const { output } = api.agentControl.methods.creatable;
  assert.deepEqual(output.parse({ creatables: offers }).creatables, offers);
  assert.equal(output.safeParse({ creatables: [definition] }).success, false);
  const bases = offers.map((offer) => ({
    ...offer,
    provider: stack.base.provider,
    providerName: "Coordinator",
    executorName: "Mac",
  }));
  const { catalog } = api.creation.methods;
  assert.deepEqual(catalog.output.parse({ bases }), { bases });
  assert.deepEqual(catalog.output.parse({ bases: [] }), { bases: [] });
});

test("a choice is required for check and create and stays outside portable requests", () => {
  const { check, create } = api.creation.methods;
  assert.deepEqual(check.input.parse({ choice, stack }), { choice, stack });
  assert.equal(check.input.safeParse({ stack }).success, false);
  for (const request of [
    { stack, name: "Helper" },
    { template: "starter", name: "Helper" },
  ]) {
    assert.deepEqual(create.input.parse({ choice, request }), { choice, request });
    assert.equal(create.input.safeParse({ request }).success, false);
    assert.equal(api.agents.methods.create.input.safeParse({ ...request, choice }).success, false);
  }
  assert.equal(api.StackBase.safeParse({ ...stack.base, choice }).success, false);
});
