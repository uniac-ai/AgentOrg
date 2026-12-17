// Placement allocates the identity once, on the same offer management planned against.
import type { Hub } from "@agentorg/hub";
import { type agentControl, PERSON } from "@agentorg/interfaces";
import { Refused, type Slot } from "@agentorg/sdk";
import type { AgentData } from "./data.js";
import type { Executors } from "./executors.js";
import type { createSessions } from "./sessions.js";

type Control = Slot<typeof agentControl>["call"];

export function allocation(
  hub: Hub,
  data: AgentData,
  executors: Executors,
  sessions: ReturnType<typeof createSessions>,
) {
  const { state } = hub;
  return {
    creatable: () => ({ creatables: executors.catalog() }),
    async allocate(
      { name, creatable, answers, choice, plugins, provision }: Parameters<Control["allocate"]>[0],
      info?: { caller: string },
    ) {
      const selected = executors
        .catalog()
        .find(
          (row) =>
            row.id === creatable &&
            (!choice ||
              (row.choice.executor === choice.executor && row.choice.revision === choice.revision)),
        );
      if (!selected) {
        if (choice)
          throw new Refused("unavailable", "The execution provider is no longer available.");
        throw new Refused("unknown", "No executor offers that agent.");
      }
      if (selected.asks.some((ask) => !ask.optional && !Object.hasOwn(answers, ask.id)))
        throw new Refused("invalid", "A required answer is missing.");
      const { executor } = selected.choice;
      const runtime = executors.get(executor);
      if (!runtime || plugins?.some((id) => !runtime.offers.some((offer) => offer.id === id)))
        throw new Refused("unavailable", "The executor lacks a required plugin.");
      const model = executors.modelOf(executor);
      const claim = sessions.claim(provision, info?.caller, selected.choice);
      const agent = state.createActor(PERSON, {
        name,
        bindings: claim ? [] : [{ slot: "model", provider: model.provider, export: model.export }],
      }).actorId;
      const r = {
        agent,
        executor,
        creatable,
        instructions: selected.instructions,
        answers,
        stopped: false,
      };
      sessions.records.set(agent, r);
      try {
        claim?.(r);
        data.save(r);
        const assignment = await sessions.admit(r, selected.choice);
        return { agent, chat: "chat", assignment };
      } catch (error) {
        if (sessions.records.has(agent)) state.closeActor(PERSON, agent);
        throw error;
      }
    },
    confirm(
      { agent, choice, assignment }: Parameters<Control["confirm"]>[0],
      info?: { caller: string },
    ) {
      sessions.confirm(agent, choice, assignment, info?.caller);
      return {};
    },
  };
}
