// The owner connects a separately running computer to management. The computer
// never gets a placement or an agent's store, and keeps serving its own tools.
import type { Hub, HubState } from "@agentorg/hub";
import { capabilityProvider, PERSON, unitProvider } from "@agentorg/interfaces";
import { describeInterface, Refused } from "@agentorg/sdk";
import { roleBindings } from "./roles.js";

type RegistrationHub = Pick<Hub, "connected"> & {
  state: Pick<HubState, "declaration" | "exposePair">;
};

const endpoints = {
  provider: describeInterface(unitProvider),
  capabilities: describeInterface(capabilityProvider),
};
const names = ["provider", "capabilities"] as const;

function compatible(hub: RegistrationHub, provider: string) {
  return names.every((name) => {
    const actual = hub.state.declaration(provider, "export", name)?.iface;
    const expected = endpoints[name];
    return actual?.id === expected.id && actual.hash === expected.hash;
  });
}

export function computerReady(hub: Hub, provider: string, management: string): boolean {
  return (
    !!management &&
    hub.connected(management) &&
    hub.connected(provider) &&
    compatible(hub, provider) &&
    roleBindings(hub.state.bindings(management), management, provider, names).complete
  );
}

/** Check both declarations and commit the pair without yielding to another registration. */
export function registerComputer(hub: RegistrationHub, provider: string, management: string): void {
  if (!management) throw new Refused("not_connected", "Management is unavailable.");
  if (!hub.connected(provider))
    throw new Refused("not_connected", "The computer provider is disconnected.");
  if (!compatible(hub, provider))
    throw new Refused("version_mismatch", "This computer provider lacks a required interface.");
  hub.state.exposePair(PERSON, { provider, to: management, exports: names });
}
