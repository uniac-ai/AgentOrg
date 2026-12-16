/**
 * Management's hub end: what it does through the Hub's `hub.actors@1`, `hub.grants@1` and
 * `hub.bindings@1`, the joining set, with its records and nothing more. It takes nothing of
 * management's other parts: what they share is in its records. What it exposes is named by strings
 * alone: the interface `tools@1` and each export's name.
 */
import type { hubActors, hubBindings, hubGrants } from "@agentorg/interfaces";
import { type Log, NotConnected, OutcomeUnknown, Refused, type Slot } from "@agentorg/sdk";
import type { z } from "zod";
import { type ComputerAuthority, computerAccess } from "./computers.js";
import {
  AGENTS_EXPORT,
  AGENTS_REACH,
  AGENTS_SLOT,
  type AgentRecord,
  holdsControl,
  type Records,
  SKILL_TOOLS_EXPORT,
  SKILLS_SLOT,
} from "./records.js";

type TheAgent = z.infer<typeof AgentRecord>;
type TheRecords = z.infer<typeof Records>;
type Actors = Slot<typeof hubActors>["call"];
type Grants = Slot<typeof hubGrants>["call"];
type Bindings = Slot<typeof hubBindings>["call"];

/** The person's own Actor, which what agents hold, and their conversations, are exposed to. */
const PERSON_CALLER = "person";

const TOOLS = "tools@1";
/** What a capability's Actor exports as itself, and what each of its connections exports. */
export const CAPABILITY_EXPORT = "capability";
export const TOOLS_EXPORT = "tools";
/** The slot an agent's Work is reached at by the agent that made it: named by its id. */
export const workSlot = (agent: string) => `work_${agent}`;
/** The slot an agent's conversations are reached at by another agent: named by its id. */
export const chatSlot = (agent: string) => `chat_${agent}`;
/** What tells a binding that reaches one agent from another. */
type AgentBinding = { slot: string; provider: string; export: string };

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));
const alreadyGone = (error: unknown) => error instanceof Refused && error.code === "unknown";

export interface HubEndParts {
  /** Management's own Actor. */
  self: string;
  /** Its colocated maker checks the current assignment before giving the person Work. */
  managedProvider?: string | undefined;
  computers?: ComputerAuthority;
  /** Its three Hub slots' calls, as this Hub connection has them. */
  hub: { actors: Actors; grants: Grants; bindings: Bindings };
  records: TheRecords;
  save(): void;
  log: Log;
}

/**
 * Management's hub end for one Hub connection. Each call through the Hub that management's build
 * and its agent end make goes through it: `actorOf`, `closeActor`, `expose`, `unexpose` and
 * `slotsOf` make one call each, as given, and give back what it answers.
 */
export function createHubEnd(parts: HubEndParts) {
  const { self, hub, records, save, log } = parts;
  const computers = parts.computers && computerAccess(parts.computers, records);

  /** `hub.actors@1`'s `get`. */
  const actorOf = (input: Parameters<Actors["get"]>[0]) => hub.actors.get(input);
  /** `hub.actors@1`'s `close`. */
  const closeActor = (input: Parameters<Actors["close"]>[0]) => hub.actors.close(input);
  /** `hub.grants@1`'s `expose`. */
  const expose = (input: Parameters<Grants["expose"]>[0]) => hub.grants.expose(input);
  /** `hub.grants@1`'s `unexpose`. */
  const unexpose = (input: Parameters<Grants["unexpose"]>[0]) => hub.grants.unexpose(input);
  /** `hub.bindings@1`'s `list`: an Actor's bindings, both ways, and so its slots. */
  const slotsOf = (input: Parameters<Bindings["list"]>[0]) => hub.bindings.list(input);

  const open = async () =>
    new Map(
      (await hub.actors.list({})).actors
        .filter((actor) => actor.state !== "closed")
        .map((actor) => [actor.actorId, actor]),
    );
  const nameOf = async (actor: string) => (await hub.actors.get({ actorId: actor })).name;

  const exposeConnection = async (agent: string, connection: string, as?: string) => {
    computers?.exclude(connection);
    const { slot } = await hub.grants.expose({
      provider: connection,
      export: TOOLS_EXPORT,
      to: agent,
      ...(as ? { as } : {}),
    });
    return slot;
  };
  /** For undoing: whatever the provider says, the thing goes. */
  const closing = (what: string, remove: () => Promise<void>) =>
    remove().catch(async (error) => {
      log.warn(`Removing ${what}: ${messageOf(error)}`);
      await hub.actors.close({ actorId: what });
    });
  /** Connect the person to an export of an Actor made for an agent; it gives the person's slot. */
  const reachPerson = async (provider: string, exported: string) => {
    computers?.exclude(provider);
    return (await hub.grants.expose({ provider, export: exported, to: PERSON_CALLER })).slot;
  };
  /**
   * Take one of those slots off the person, if it is still bound to `provider`. One that has
   * gone, or whose name another Actor's export has since been given, is left alone.
   */
  const unreachPerson = async (slot: string, provider: string) => {
    // Scoped children lose their bindings together when the exact child is closed.
    if (computers?.family(provider)) return;
    const { bindings } = await hub.bindings.list({ actor: PERSON_CALLER });
    if (!bindings.some((one) => one.slot === slot && one.provider === provider)) return;
    await hub.grants.unexpose({ to: PERSON_CALLER, slot }).catch((error) => {
      if (!alreadyGone(error)) throw error;
    });
  };
  /**
   * An agent's conversations reach the person. The Hub keeps that across an update of either
   * end, and drops it when the agent stops offering them, so it is made again each time it
   * connects: nothing changes when it is there.
   */
  const reachChats = async (agent: string) => {
    const record = records.agents[agent];
    if (!record || !(await hub.actors.get({ actorId: agent })).connected) return;
    await hub.grants.expose({ provider: agent, export: record.chat, to: PERSON_CALLER });
  };
  /** What is bound to an agent now, each as its slot and provider. */
  const boundTo = async (agent: string) =>
    new Set(
      (await hub.bindings.list({ actor: agent })).bindings
        .filter((binding) => binding.consumer === agent)
        .map((binding) => `${binding.slot} ${binding.provider}`),
    );

  /**
   * The connections a living agent has now; what is exposed to it is the Hub's to say. Management's
   * skill tools, which every agent has, are none.
   */
  const toolsOf = async (agent: string) =>
    (await hub.bindings.list({ actor: agent })).bindings.filter(
      (binding) =>
        binding.consumer === agent &&
        binding.interface === TOOLS &&
        !computers?.family(binding.provider) &&
        !madeWork(agent, binding) &&
        !(binding.provider === self && binding.export === SKILL_TOOLS_EXPORT),
    );
  /** Whether a binding of `maker`'s is the Work of an agent it made, which no page shows. */
  const madeWork = (maker: string, binding: AgentBinding) =>
    records.agents[binding.provider]?.parent?.agent === maker &&
    binding.slot === workSlot(binding.provider);
  /** Whether a binding of `holder`'s is one of its reach to another agent, as management made it. */
  const agentReach = (holder: string, binding: AgentBinding) =>
    madeWork(holder, binding) ||
    (binding.slot === chatSlot(binding.provider) &&
      binding.export === records.agents[binding.provider]?.chat);

  const closeAll = async (connections: { connection: string }[], provider: string) => {
    for (const { connection } of connections) {
      if (computers && (computers.family(provider) || computers.family(connection))) {
        if (provider !== connection && computers.family(connection) === provider)
          parts.computers?.close(provider, connection);
      } else await hub.actors.close({ actorId: connection });
    }
  };

  /**
   * Take back from `holder` its reach to other agents, or to `agent` alone: what `which` says, by
   * default their Work and their conversations.
   */
  const unreach = async (
    holder: string,
    agent?: string,
    which: (binding: AgentBinding) => boolean = (binding) => agentReach(holder, binding),
  ) => {
    for (const binding of (await hub.bindings.list({ actor: holder })).bindings)
      if (
        binding.consumer === holder &&
        which(binding) &&
        (agent === undefined || binding.provider === agent)
      )
        await hub.grants.unexpose({ to: holder, slot: binding.slot }).catch((error) => {
          if (!alreadyGone(error)) throw error;
        });
  };

  /**
   * Have every agent holding control, or only `actor` if it is one, reach management's tools at
   * `control`, which answer its control: one whose control was mounted before mounting gave it
   * them, too. Nothing changes where they are there.
   */
  const reachControl = async (actor?: string) => {
    for (const [agent, record] of Object.entries(records.agents)) {
      if (actor !== undefined && agent !== actor) continue;
      if (!holdsControl(record, self)) continue;
      await exposeConnection(agent, self, AGENTS_SLOT).catch((error) => {
        if (!alreadyGone(error)) log.warn(`Reaching management for control: ${messageOf(error)}`);
      });
    }
  };
  /** Take management's tools at `control` off an agent that holds control no more. */
  const unreachControl = (agent: string) =>
    hub.grants.unexpose({ to: agent, slot: AGENTS_SLOT }).catch((error) => {
      if (!alreadyGone(error)) throw error;
    });
  /**
   * Take management's `agents@1` off every agent it is exposed to at `AGENTS_REACH`, as a release
   * before exposed it to one holding control: an agent's control is management's tools now. One
   * already gone is gone, and nothing changes where none is.
   */
  const unreachManagement = async () => {
    for (const binding of (await hub.bindings.list({ actor: self })).bindings)
      if (
        binding.provider === self &&
        binding.export === AGENTS_EXPORT &&
        binding.slot === AGENTS_REACH &&
        records.agents[binding.consumer]
      )
        await hub.grants.unexpose({ to: binding.consumer, slot: AGENTS_REACH }).catch((error) => {
          if (!alreadyGone(error)) throw error;
        });
  };
  /**
   * Expose management's skill tools to an agent at `SKILLS_SLOT`: it is there already, or made. As
   * an agent is made, one that can't be is its creation's failure; else it is logged.
   */
  const reachSkills = async (agent: string, making = false) => {
    try {
      await hub.grants.expose({
        provider: self,
        export: SKILL_TOOLS_EXPORT,
        to: agent,
        as: SKILLS_SLOT,
      });
    } catch (error) {
      if (making) throw error;
      // An agent of a release before declares its own slot there until it is back without it,
      // when this is done again.
      if (alreadyGone(error) || (error instanceof Refused && error.code === "conflict")) return;
      log.warn(`Reaching management for skills: ${messageOf(error)}`, { agent });
    }
  };
  /**
   * Before an agent is given its list: management's tools exposed to it where it reads them, so
   * the turn its list lets run lists them. Its skill tools at `settings`, and its tools at
   * `control` while it holds control. `false` while it can't have them yet, and its list is owed:
   * an agent of a release before declares its own `settings` slot until it is back without it,
   * and management may not reach the Hub yet. A slot it can't have for another reason, such as
   * another connection there, is logged, and its list given without it.
   */
  const reachTools = async (agent: string, record: TheAgent): Promise<boolean> => {
    const later = (error: unknown) =>
      error instanceof NotConnected ||
      error instanceof OutcomeUnknown ||
      (error instanceof Refused && error.code === "not_connected");
    try {
      await hub.grants.expose({
        provider: self,
        export: SKILL_TOOLS_EXPORT,
        to: agent,
        as: SKILLS_SLOT,
      });
    } catch (error) {
      if (later(error)) return false;
      // Its own slot, of a release before, is there unbound once management starts without the
      // export it was bound to: it goes when the agent is back. Anything else exposed there stays.
      if (error instanceof Refused && error.code === "conflict")
        try {
          const { bindings } = await hub.bindings.list({ actor: agent });
          if (
            !bindings.some(
              (one) => one.consumer === agent && one.slot === SKILLS_SLOT && one.exposed,
            )
          )
            return false;
        } catch (asking) {
          if (later(asking)) return false;
        }
      if (!alreadyGone(error))
        log.warn(`Giving an agent its list without management's skill tools: ${messageOf(error)}`, {
          agent,
        });
    }
    if (holdsControl(record, self))
      try {
        await exposeConnection(agent, self, AGENTS_SLOT);
      } catch (error) {
        if (later(error)) return false;
        if (!alreadyGone(error))
          log.warn(
            `Giving an agent its list without management's tools at control: ${messageOf(error)}`,
            { agent },
          );
      }
    return true;
  };
  /**
   * Make the person's slots to what agents hold again, where the Hub has dropped one, as it
   * does when an Actor stops offering its export or offers it as another interface. Nothing
   * changes where they are there. `actor` is the one that came back; with none, every one is
   * looked at.
   */
  const reachHeld = async (actor?: string) => {
    let changed = false;
    for (const [agent, record] of Object.entries(records.agents))
      for (const held of record.capabilities) {
        // Managed self-views are refreshed atomically by holdOwns, including on reconnect.
        if (record.provider === parts.managedProvider && held.from === agent) continue;
        // One with no Actor has nothing to reach.
        const { actor: its, person } = held;
        if (!its || !person || computers?.family(its)) continue;
        const unit = record.units.find((one) => one.instance === held.from);
        // One the agent holds of itself has its operations in the agent's own `tools`.
        const operations =
          held.from === agent
            ? Object.keys(person.operations).map((slot) => ({ slot, connection: its }))
            : (unit?.connections ?? []);
        const ends = [
          {
            provider: its,
            exported: CAPABILITY_EXPORT,
            was: person.capability,
            set(slot: string) {
              person.capability = slot;
            },
          },
          ...operations.map(({ slot, connection }) => ({
            provider: connection,
            exported: TOOLS_EXPORT,
            was: person.operations[slot],
            set(to: string) {
              person.operations[slot] = to;
            },
          })),
        ];
        for (const end of ends) {
          if (actor !== undefined && end.provider !== actor) continue;
          try {
            const slot = await reachPerson(end.provider, end.exported);
            if (slot === end.was) continue;
            end.set(slot);
            changed = true;
          } catch (error) {
            // Not there to be reached now: it is made when it comes back.
            log.warn(`Reaching what an agent holds: ${messageOf(error)}`);
          }
        }
      }
    if (changed) save();
  };

  return {
    computers,
    actorOf,
    closeActor,
    expose,
    unexpose,
    slotsOf,
    openActors: open,
    nameOf,
    exposeConnection,
    closing,
    reachPerson,
    unreachPerson,
    reachChats,
    boundTo,
    toolsOf,
    madeWork,
    closeAll,
    unreach,
    /** Take off what an agent reaches of other agents through its control. */
    unreachAgents: (agent: string) => unreach(agent),
    reachControl,
    unreachControl,
    unreachManagement,
    /** Expose management's skill tools to one agent; as it is made, one that can't be fails it. */
    reachSkillsOf: reachSkills,
    /**
     * Have every agent, or only `actor` if it is one, reach management's skill tools: one kept
     * before they were exposed, too. Nothing changes where they are there.
     */
    reachSkills: async (actor?: string) => {
      for (const agent of Object.keys(records.agents))
        if (actor === undefined || agent === actor) await reachSkills(agent);
    },
    reachTools,
    reachHeld,
  };
}

export type HubEnd = ReturnType<typeof createHubEnd>;
