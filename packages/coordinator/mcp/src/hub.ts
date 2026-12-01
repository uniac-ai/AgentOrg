// The hub end: each connection's identity on the Hub, made, named and closed through
// `hub.actors@1`.
import { hubActors } from "@agentorg/interfaces";
import type { Slot } from "@agentorg/sdk";

/** The provider's slot: `hub.actors@1`, as `actors`. */
export const hubSlots = { actors: hubActors };

/** The identities the provider makes and closes on the Hub, through its `actors` slot. */
export function hubEnd(actors: Slot<typeof hubActors>) {
  return {
    /** A new Actor named `name`, for one connection: its id and its credential. */
    create: (name: string) => actors.call.create({ name }),
    /** What an Actor is named. */
    nameOf: async (actorId: string) => (await actors.call.get({ actorId })).name,
    /** Close a connection's Actor: it leaves the Hub for good. */
    close: (actorId: string) => actors.call.close({ actorId }),
  };
}
