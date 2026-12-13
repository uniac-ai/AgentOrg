// The owner connects a separately running computer to management. The computer
// never gets a placement or an agent's store, and keeps serving its own tools.
import type { Hub, HubState } from "@agentorg/hub";
import { capabilityProvider, PERSON, unitProvider } from "@agentorg/interfaces";
import { describeInterface, Refused } from "@agentorg/sdk";

type RegistrationHub = Pick<Hub, "connected"> & {
  state: Pick<HubState, "declaration" | "exposePair">;
};

const endpoints = { provider: unitProvider, capabilities: capabilityProvider };
const names = ["provider", "capabilities"] as const;

/** Check both declarations and commit the pair without yielding to another registration. */
export function registerComputer(hub: RegistrationHub, provider: string, management: string): void {
  if (!management) throw new Refused("not_connected", "Management is unavailable.");
  if (!hub.connected(provider))
    throw new Refused("not_connected", "The computer provider is disconnected.");
  for (const name of names) {
    const actual = hub.state.declaration(provider, "export", name)?.iface;
    const expected = describeInterface(endpoints[name]);
    if (actual?.id !== expected.id || actual.hash !== expected.hash)
      throw new Refused("version_mismatch", "This computer provider lacks a required interface.");
  }
  hub.state.exposePair(PERSON, { provider, to: management, exports: names });
}
