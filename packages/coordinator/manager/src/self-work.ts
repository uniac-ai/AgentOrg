// An agent's own capability belongs to its assigned definition. New managed
// records and returning self-views both use placement's checked grant transaction.
import { isDeepStrictEqual } from "node:util";
import { type Log, Refused } from "@agentorg/sdk";
import type { z } from "zod";
import type { AgentEnd, BaseOffer, Choice } from "./agent.js";
import { CAPABILITY_EXPORT, type HubEnd, TOOLS_EXPORT } from "./hub.js";
import type { AgentRecord } from "./records.js";

type Agent = z.infer<typeof AgentRecord>;
type Own = NonNullable<BaseOffer["capability"]>;
type Held = Agent["capabilities"][number];

export interface WorkAuthority {
  readonly provider: string;
  offer(agent: string): BaseOffer | undefined;
  withWork(agent: string, choice: Choice, apply: (slots: readonly string[]) => undefined): void;
}

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

export function createSelfWork(parts: {
  placement?: WorkAuthority | undefined;
  agents: Record<string, Agent>;
  agentProviders: AgentEnd["agentProviders"];
  hub: Pick<HubEnd, "reachPerson" | "unreachPerson">;
  serial: (agent: string, work: () => Promise<void>) => Promise<void>;
  save: () => void;
  log: Pick<Log, "warn">;
}) {
  const { placement, agents, agentProviders, hub, serial, save, log } = parts;

  /**
   * Have the agent hold what its creatable gives it of itself: the person is connected to the
   * agent's own `capability` and `tools`, as to a unit's capability's Actor and connections.
   */
  const ownRecordOf = (agent: string, own: Own, [capability, tools]: readonly string[]): Held => {
    if (!capability) throw new Refused("unavailable", "The capability is unavailable.");
    const operations: Record<string, string> = {};
    for (const { slot } of own.views) {
      if (!slot) continue;
      if (!tools) throw new Refused("unavailable", "The capability's tools are unavailable.");
      operations[slot] = tools;
    }
    return {
      id: own.id,
      title: own.title,
      from: agent,
      actor: agent,
      slots: [],
      surfaces: [],
      views: own.views,
      person: { capability, operations },
    };
  };
  const holdOwn = async (agent: string, own: Own, undo?: (() => unknown)[]) => {
    const reach = async (exported: string) => {
      const slot = await hub.reachPerson(agent, exported);
      undo?.push(() => hub.unreachPerson(slot, agent));
      return slot;
    };
    const slots = [await reach(CAPABILITY_EXPORT)];
    if (own.views.some((view) => view.slot)) slots.push(await reach(TOOLS_EXPORT));
    return ownRecordOf(agent, own, slots);
  };

  /** Whether an agent holds Work of its own with an operation to call. */
  const compatible = (agent: string, held: Held, own: Own) =>
    held.actor === agent &&
    held.id === own.id &&
    !!held.person &&
    isDeepStrictEqual(
      held.views.map((view) => [view.slot, view.operation]),
      own.views.map((view) => [view.slot, view.operation]),
    );
  const givesWork = (agent: string, offer?: BaseOffer) =>
    agents[agent]?.capabilities.some(
      (one) =>
        one.from === agent &&
        Object.keys(one.person?.operations ?? {}).length > 0 &&
        (!offer || (!!offer.capability && compatible(agent, one, offer.capability))),
    ) === true;
  /**
   * Have each agent hold what its creatable gives it of itself where it doesn't yet, as an agent
   * made before its creatable gave one: once the agent is there to be reached. `agent` limits it
   * to that one. On reconnect also repair saved managed Work through the same checked grant.
   */
  const holdOwns = async (agent?: string, reconnect = false) => {
    if (agent !== undefined && !Object.hasOwn(agents, agent)) return;
    const asked = new Map<string, Promise<BaseOffer[]>>();
    const creatablesOf = (provider: ReturnType<AgentEnd["agentProviders"]>[number]) => {
      let creatables = asked.get(provider.actor);
      if (!creatables) {
        creatables = provider.call.creatable({}).then((one) => one.creatables);
        asked.set(provider.actor, creatables);
      }
      return creatables;
    };
    for (const id of agent === undefined ? Object.keys(agents) : [agent]) {
      await serial(id, async () => {
        const record = agents[id];
        if (!record) return;
        const previous = record.capabilities.find((one) => one.from === id);
        try {
          const authority = placement?.provider === record.provider ? placement : undefined;
          if (previous && (!authority || !reconnect)) return;
          let offered = authority?.offer(id);
          if (!authority) {
            const provider = agentProviders().find((one) => one.actor === record.provider);
            if (!provider) return;
            const matches = (await creatablesOf(provider)).filter(
              (one) => one.id === record.creatable,
            );
            if (matches.length !== 1 || matches[0]?.instructions !== record.instructions) return;
            offered = matches[0];
          }
          if (offered?.id !== record.creatable) return;
          const own = offered.capability;
          if (!own || record.capabilities.some((one) => one !== previous && one.id === own.id))
            return;
          if (!authority) {
            record.capabilities.push(await holdOwn(id, own));
            save();
            return;
          }
          // Repair only the same self-view. Keep the saved capability and any
          // fields from a later version, changing just the person's actual slots.
          if (previous && !compatible(id, previous, own)) return;
          const before = record.capabilities;
          let persisted = false;
          try {
            authority.withWork(id, offered.choice, (slots) => {
              const held = ownRecordOf(id, own, slots);
              if (previous && isDeepStrictEqual(previous.person, held.person)) return;
              record.capabilities = previous
                ? before.map((one) => (one === previous ? { ...one, person: held.person } : one))
                : [...before, held];
              save();
              persisted = true;
            });
          } catch (error) {
            record.capabilities = before;
            if (persisted) save();
            throw error;
          }
        } catch (error) {
          // Not there to be reached now: it is held when it comes back.
          log.warn(`Holding what an agent gives itself: ${messageOf(error)}`);
        }
      });
    }
  };

  // A hello can arrive before assignment is ready. Never wait for an agent's
  // management queue in the placement queue that it may be waiting for.
  const assignmentReady = (agent: string, reach: () => Promise<void>) => {
    return holdOwns(agent, true)
      .then(reach)
      .catch((error) => {
        if (!(error instanceof Refused && error.code === "unknown"))
          log.warn(`Reaching an agent's Work: ${messageOf(error)}`);
      });
  };
  return { holdOwn, holdOwns, givesWork, assignmentReady };
}
