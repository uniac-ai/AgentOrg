// Executor discovery validates the executor's login. An agent has its own grant.
// Only an owner move from a matching source may change that grant.
import { isDeepStrictEqual } from "node:util";
import type { BindingRecord, Hub, HubState } from "@agentorg/hub";
import { llmSession, PERSON } from "@agentorg/interfaces";
import { describeInterface, Refused } from "@agentorg/sdk";

const expected = describeInterface(llmSession);

export function modelOf(state: HubState, actor: string, role: "agent" | "executor") {
  const route = state.resolveCall(actor, "model");
  if (
    !route ||
    route.binding.exposed ||
    route.binding.mismatched ||
    route.target.iface.id !== expected.id ||
    route.target.iface.hash !== expected.hash
  )
    throw new Refused("unavailable", `The ${role} needs a compatible model binding.`);
  return route.binding;
}

const sameRoute = (a: BindingRecord, b: BindingRecord) =>
  a.provider === b.provider && a.export === b.export;

export function assignmentModel(
  hub: Hub,
  agent: string,
  source: string,
  destination: BindingRecord,
) {
  const { state } = hub;
  const current = modelOf(state, agent, "agent");
  const moving = source !== destination.consumer;
  const transfer = moving && !sameRoute(current, destination);
  const grants = new Map([
    [agent, current],
    [destination.consumer, destination],
  ]);
  if (transfer) {
    const original = modelOf(state, source, "executor");
    if (!sameRoute(current, original))
      throw new Refused("unavailable", "Bind the agent to the destination model before moving it.");
    grants.set(source, original);
  }

  // A removed grant can be recreated with the same timestamp while the source drains.
  let removed = false;
  const close = state.onBindingsRemoved((bindings) => {
    if (bindings.some((b) => b.slot === "model" && grants.has(b.consumer))) removed = true;
  });
  const changed = () => new Refused("unavailable", "The model binding changed during assignment.");
  function check() {
    if (removed) throw changed();
    for (const [actor, binding] of grants)
      if (
        !isDeepStrictEqual(modelOf(state, actor, actor === agent ? "agent" : "executor"), binding)
      )
        throw changed();
    if (moving && !hub.connected(destination.provider))
      throw new Refused("unavailable", "The destination's model is disconnected.");
  }
  return {
    check,
    close,
    transfer() {
      if (!transfer) return;
      grants.delete(agent);
      state.unbind(PERSON, agent, "model");
      check();
      state.bind(PERSON, {
        consumer: agent,
        slot: "model",
        provider: destination.provider,
        export: destination.export,
      });
      const next = modelOf(state, agent, "agent");
      if (!sameRoute(next, destination)) throw changed();
      grants.delete(source);
      grants.set(agent, next);
    },
  };
}
