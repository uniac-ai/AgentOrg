// The owner connects a separately running computer to management. The computer
// never gets a placement or an agent's store, and keeps serving its own tools.
import { capabilityProvider, PERSON, unitProvider } from "@agentorg/interfaces";
import { describeInterface, Refused } from "@agentorg/sdk";
import type { ProgramKit } from "./programs.js";

type Binding = {
  consumer: string;
  provider: string;
  slot: string;
  export: string;
  exposed?: boolean;
};

const endpoints = { provider: unitProvider, capabilities: capabilityProvider };

/** Grant both sides of the computer contract after checking them together. */
export async function registerComputer(
  kit: Pick<ProgramKit, "call">,
  provider: string,
  management?: string,
) {
  const { call } = kit;
  const bindings = async (actor: string) =>
    (await call<{ bindings: Binding[] }>("bindings", "list", { actor })).bindings;
  const to =
    management ??
    (await bindings(PERSON)).find(
      (b) => b.consumer === PERSON && b.slot === "agents" && b.export === "agents",
    )?.provider;
  if (!to) throw new Refused("not_connected", "Management is unavailable.");
  const { connected } = await call<{ connected: boolean }>("actors", "get", { actorId: provider });
  if (!connected) throw new Refused("not_connected", "The computer provider is disconnected.");
  const { exports } = await call<{
    exports: { export: string; interface: string; hash: string }[];
  }>("exports", "list", { actor: provider });
  for (const [name, iface] of Object.entries(endpoints)) {
    const expected = describeInterface(iface);
    if (
      !exports.some(
        (entry) =>
          entry.export === name && entry.interface === expected.id && entry.hash === expected.hash,
      )
    )
      throw new Refused("version_mismatch", "This computer provider lacks a required interface.");
  }
  const before = await bindings(to);
  const added: string[] = [];
  try {
    for (const name of Object.keys(endpoints)) {
      if (
        before.some(
          (b) => b.consumer === to && b.provider === provider && b.exposed && b.export === name,
        )
      )
        continue;
      const { slot } = await call<{ slot: string }>("grants", "expose", {
        provider,
        export: name,
        to,
      });
      added.push(slot);
    }
  } catch (error) {
    // Do not remove a grant that preceded this attempt, or a slot since reused.
    if (added.length) {
      for (const b of await bindings(to))
        if (b.consumer === to && b.provider === provider && b.exposed && added.includes(b.slot))
          await call("grants", "unexpose", { to, slot: b.slot });
    }
    throw error;
  }
}
