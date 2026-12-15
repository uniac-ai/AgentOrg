/**
 * Management's agent end: what it does through the agent providers exposed to it, `agent.control`
 * of the provider set, with its records and nothing more. It takes nothing of management's other
 * parts: what it calls of them, the hub end's calls and what is on offer, it is handed.
 *
 * Each agent's provider is given what is mounted on the agent, in `agent.control@1`'s `mounted`:
 * the tree of what is mounted on it, worked out from its record each time, so nothing new is kept.
 *
 * - `instructions` and `skills` are management's own: the words it is told of itself, and the
 *   skills exposed to it, each with what its `ALWAYS.md` says. No caller mounts or unmounts them.
 * - `offered`, management's own too, while it holds control: the text of what it can mount.
 * - `control`, while it holds an AgentOrg control unit, held by its executor.
 * - Each plugin of a capability a unit built for it, or its creatable gave it, held by its
 *   executor, under the plugin's own name.
 * - Each capability mounted on it through management, by the provider that made it.
 */
import {
  agentControl,
  type ExecutionChoice,
  type ProvidedStatus,
  type SettingsRoot,
  type SkillEntry,
} from "@agentorg/interfaces";
import { type Interface, type Log, Refused, type Slot } from "@agentorg/sdk";
import type { z } from "zod";
import {
  type AgentRecord,
  CONTROL_ROOT,
  holdsControl,
  OFFERED_ROOT,
  type Offered,
  type Records,
  type StackInput,
  unitControls,
} from "./records.js";

type TheAgent = z.infer<typeof AgentRecord>;
type TheRecords = z.infer<typeof Records>;
type Root = z.infer<typeof SettingsRoot>;
type Agents = Slot<typeof agentControl>["call"];
export type Choice = z.infer<typeof ExecutionChoice>;
export type BaseOffer = Awaited<ReturnType<Agents["creatable"]>>["creatables"][number];
type StackBase = StackInput["base"];

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));
const alreadyGone = (error: unknown) => error instanceof Refused && error.code === "unknown";

/** The file of a skill whose words its agent is told in every request while it has the skill. */
export const ALWAYS = "ALWAYS.md";
/** The most of it an agent is told, in characters, as the agent provider tells it. */
const ALWAYS_MAX = 2_000;
/** What a skill always says, from its `ALWAYS.md`: trimmed, and cut where a character ends. */
export function alwaysOf(text: string | undefined) {
  const trimmed = text?.trim();
  if (!trimmed) return undefined;
  const cut = trimmed.slice(0, ALWAYS_MAX);
  return /[\uD800-\uDBFF]$/.test(cut) ? cut.slice(0, -1) : cut;
}

/**
 * The tree of what is mounted on an agent, in order: management's own roots, its control, its
 * capabilities' plugins, then what was mounted on it. `self` is management's own id, whose control
 * unit it looks for; `told` and `skills` are what management tells it of itself, each skill with
 * what it always says (`always`) if it has that. An agent holding control is told, as `offered`,
 * what `offered` gives of what it can mount, given every capability the tree names.
 */
export function treeOf(
  record: TheAgent,
  self: string,
  told: string,
  skills: (z.infer<typeof SkillEntry> & { always?: string })[],
  offered: (named: string[]) => string | undefined = () => undefined,
): Root[] {
  const tree = rootsOf(record, self, told, skills);
  const text = holdsControl(record, self)
    ? offered(tree.map(({ capability }) => capability))
    : undefined;
  if (text === undefined) return tree;
  const [instructions, skilled, ...rest] = tree as [Root, Root, ...Root[]];
  return [
    instructions,
    skilled,
    { mounted: OFFERED_ROOT, capability: OFFERED_ROOT, arguments: { text } },
    ...rest,
  ];
}

/** The tree but for `offered`. */
function rootsOf(
  record: TheAgent,
  self: string,
  told: string,
  skills: (z.infer<typeof SkillEntry> & { always?: string })[],
): Root[] {
  const held = record.provider;
  const control = unitControls(record, self);
  return [
    { mounted: "instructions", capability: "instructions", arguments: { text: told } },
    { mounted: "skills", capability: "skills", arguments: { skills } },
    ...(control
      ? [{ mounted: CONTROL_ROOT, capability: CONTROL_ROOT, arguments: {}, provider: held }]
      : []),
    ...record.capabilities.flatMap(({ plugins = [] }) =>
      plugins.map(({ name, settings }) => ({
        mounted: name,
        capability: name,
        arguments: settings ?? {},
        provider: held,
      })),
    ),
    ...record.mounted.map(({ mounted, capability, arguments: given, provider }) => ({
      mounted,
      capability,
      arguments: given,
      provider,
    })),
  ];
}

/** The most characters of the list of what it can mount, told in every request. */
export const OFFERED_MAX = 4_000;

/**
 * What the agent is told it can mount: each capability on offer by its id and description, and
 * whether it holds it now, as its skills are named. Nothing when none is on offer.
 */
export function offeredText(capabilities: Offered[], mounted: string[]): string | undefined {
  if (capabilities.length === 0) return undefined;
  const lines = capabilities.map(
    ({ id, title, description }) =>
      `- ${id} (${title}${mounted.includes(id) ? ", mounted" : ""}): ${description}`,
  );
  return `## Capabilities
A capability gives you more to do and know, from your next message. Mount one on yourself with control__capability_mount when what you're asked needs it, and take it off with control__capability_unmount.
${lines.join("\n")}`;
}

/**
 * What an agent is told it can mount, given every capability its tree names: cut, where a character
 * ends, to what it is told of it.
 */
export const offeredOf = (onOffer: Offered[]) => (named: string[]) => {
  const said = offeredText(onOffer, named);
  if (said === undefined) return undefined;
  const cut = said.slice(0, OFFERED_MAX);
  return /[\uD800-\uDBFF]$/.test(cut) ? cut.slice(0, -1) : cut;
};

export interface AgentEndParts {
  /** Management's own Actor. */
  self: string;
  /** The providers of an interface exposed to management now, as this Hub connection has them. */
  exposed<T>(iface: Interface): { actor: string; call: T }[];
  /** The hub end's calls it makes. */
  hub: {
    /**
     * Before an agent is given its list: management's tools exposed to it where it reads them.
     * `false` while it can't have them yet, and its list is owed.
     */
    reachTools(agent: string, record: TheAgent): Promise<boolean>;
    /** An Actor's name on the Hub. */
    nameOf(actor: string): Promise<string>;
    /** `hub.actors@1`'s `close`, made once, as given. */
    closeActor(input: { actorId: string }): Promise<unknown>;
  };
  /** The skills: what one says of itself, and a file of one, `SKILL.md` if no `path`. */
  library: {
    entry(name: string): z.infer<typeof SkillEntry> | undefined;
    read(name: string, path?: string): string | undefined;
  };
  records: TheRecords;
  /** Agents being made, which their provider is given its list of too. */
  creating: Map<string, TheAgent>;
  recordOf(agent: string): TheAgent;
  /** An agent's record, one being made too. */
  settingsOf(agent: string): TheAgent;
  log: Log;
  /** What the capability providers offer now, as kept: read when called. */
  onOffer(): Offered[];
  /** The read of what is on offer under way, if one is: read when called. */
  offersRead(): Promise<void> | undefined;
}

/**
 * Management's agent end for one Hub connection: the agent providers exposed to it, each agent's
 * provider given its list and owed it until it takes one, an agent's status, start, stop and
 * removal through its provider, and the base of a stack.
 */
export function createAgentEnd(parts: AgentEndParts) {
  const {
    self,
    exposed,
    hub,
    library,
    records,
    creating,
    recordOf,
    settingsOf,
    log,
    onOffer,
    offersRead,
  } = parts;

  const agentProviders = () => exposed<Agents>(agentControl);
  const named = <T extends { actor: string }>(list: T[], actor: string, what: string) => {
    const found = list.find((one) => one.actor === actor);
    if (!found) throw new Refused("unknown", `${actor} isn't a connected ${what}.`);
    return found;
  };

  /**
   * What is mounted on an agent now, as its provider is given it: the tree, with the words
   * management tells it of itself and the skills exposed to it, each with what its `ALWAYS.md`
   * says, so the agent reads nothing for it.
   */
  const listOf = (agent: string) => {
    const record = settingsOf(agent);
    const { instructions, purpose, parent, skills: names } = record;
    // A message from its maker says it is from its id: this says whose that is, while the
    // maker is here. Its name is the maker's own words, kept to one line.
    const maker = parent && records.agents[parent.agent] ? parent : undefined;
    const told = [
      instructions,
      ...(purpose ? [`What you are for: ${purpose}`] : []),
      ...(maker
        ? [
            `You were made by the agent ${JSON.stringify(maker.name.replace(/\s+/g, " ").trim())} (${maker.agent}). Its messages to you say they are from ${maker.agent}.`,
          ]
        : []),
    ].join("\n\n");
    const exposed = names.flatMap((name) => {
      const entry = library.entry(name);
      const always = entry && alwaysOf(library.read(name, ALWAYS));
      return entry ? [always ? { ...entry, always } : entry] : [];
    });
    return treeOf(record, self, told, exposed, offeredOf(onOffer()));
  };
  /** Each agent's giving now, so each is given its list after the one before has answered. */
  const giving = new Map<string, Promise<void>>();
  /** Each agent's last giving asked for, while it hasn't begun: it gives the newest list. */
  const waiting = new Map<string, Promise<void>>();
  /**
   * The agents whose provider hasn't taken their list: it wasn't there to be called, or didn't
   * answer. Each is owed its list until its provider takes one.
   */
  const owed = new Set<string>();
  /**
   * Give an agent's provider what is mounted on the agent now, and settle once it has answered:
   * the list is made as it goes, so the last given is the newest. A list its provider doesn't
   * take, because it isn't there or doesn't answer, is owed, and nothing fails for it: it is
   * given again at whatever shows the provider may take it now, whether or not what is mounted
   * changes meanwhile.
   */
  const give = (agent: string) => {
    const done = (giving.get(agent) ?? Promise.resolve()).then(async () => {
      if (waiting.get(agent) === done) waiting.delete(agent);
      // What is on offer is told in it: a read under way is waited for.
      await offersRead();
      const record = creating.get(agent) ?? records.agents[agent];
      // One gone meanwhile is owed nothing.
      if (!record) return void owed.delete(agent);
      const provider = agentProviders().find((one) => one.actor === record.provider);
      if (!provider) return void owed.add(agent);
      // Its tools first, so the turn its list lets run lists them: one that can't have them
      // yet is owed its list.
      if (!(await hub.reachTools(agent, record))) return void owed.add(agent);
      try {
        await provider.call.mounted({ agent, mounted: listOf(agent) });
      } catch (error) {
        owed.add(agent);
        log.warn(`Giving an agent what is mounted on it: ${messageOf(error)}`, { agent });
        return;
      }
      owed.delete(agent);
      // It answers: what it is owed for its other agents, it may take now too.
      giveOwed(record.provider);
    });
    giving.set(agent, done);
    waiting.set(agent, done);
    void done.then(() => {
      if (giving.get(agent) === done) giving.delete(agent);
    });
    return done;
  };
  /** Give every agent of `actor`, or of every agent provider there now, its list. */
  const giveAll = (actor?: string) => {
    for (const [agent, record] of Object.entries(records.agents))
      if (actor === undefined || record.provider === actor) void give(agent);
  };
  /**
   * Give each agent owed its list, or each of `actor`'s, again: one with a giving that hasn't
   * begun has it given already.
   */
  const giveOwed = (actor?: string) => {
    for (const agent of owed) {
      const record = creating.get(agent) ?? records.agents[agent];
      if (!waiting.has(agent) && (actor === undefined || record?.provider === actor))
        void give(agent);
    }
  };
  /**
   * What is mounted on the agent changed: its provider is given its list. It settles once the
   * provider has answered.
   */
  const changed = (agent: string) => give(agent);
  const agentStatus = async (
    agent: string,
    provider: string,
  ): Promise<z.infer<typeof ProvidedStatus>> => {
    let status: z.infer<typeof ProvidedStatus>;
    try {
      status = await named(agentProviders(), provider, "agent provider").call.status({ agent });
    } catch {
      return { state: "down" as const, detail: "Its provider can't be reached." };
    }
    // It answers: what it is owed for its agents, it may take now.
    giveOwed(provider);
    return status;
  };
  /** Remove an agent through its provider; one that has lost it leaves only the Actor. */
  const removeAgent = async (agent: string, provider: string) => {
    const maker = agentProviders().find((one) => one.actor === provider);
    try {
      if (maker) return void (await maker.call.retire({ agent }));
    } catch (error) {
      if (!alreadyGone(error)) throw error;
    }
    await hub.closeActor({ actorId: agent });
  };

  /** An agent's own provider, which runs it and keeps its model. */
  const makerOf = (agent: string) =>
    named(agentProviders(), recordOf(agent).provider, "agent provider").call;
  const startAgent = async (agent: string) => makerOf(agent).start({ agent });
  const stopAgent = async (agent: string) => makerOf(agent).stop({ agent });

  /** The agent providers there when what is exposed to management last changed. */
  let providersNow = new Set<string>();
  /**
   * What is exposed to management changed: an agent provider exposed anew, as at management's
   * start, is given its agents' lists; and any that didn't take a list may take it now.
   */
  const providersChanged = () => {
    const now = new Set(agentProviders().map(({ actor }) => actor));
    const added = [...now].filter((actor) => !providersNow.has(actor));
    const changed = added.length > 0 || now.size !== providersNow.size;
    for (const actor of added) giveAll(actor);
    providersNow = now;
    giveOwed();
    return changed;
  };

  const baseOf = async (base: StackBase, choice?: Choice) => {
    const provider = agentProviders().find((one) => one.actor === base.provider);
    if (!provider)
      throw new Refused("unknown", `${base.provider} isn't a connected agent provider.`);
    const { creatables } = await provider.call.creatable({});
    const creatable = creatables.find(
      (one) =>
        one.id === base.creatable &&
        (!choice ||
          (one.choice.executor === choice.executor && one.choice.revision === choice.revision)),
    );
    if (choice && !creatable)
      throw new Refused("unavailable", "The selected execution provider is no longer available.");
    if (!creatable) throw new Refused("unknown", `${base.provider} offers no ${base.creatable}.`);
    return { provider, creatable };
  };
  const baseProviderNamed = async (name: string) => {
    for (const { actor } of agentProviders()) if ((await hub.nameOf(actor)) === name) return actor;
    throw new Refused("unknown", `No connected agent provider is called ${name}.`);
  };

  return {
    /** The agent providers exposed to management now. */
    agentProviders,
    /** What is mounted on the agent now: one being made, too. */
    listOf,
    /** Give the agent's provider what is mounted on the agent now; it never fails. */
    give,
    giveAll,
    giveOwed,
    changed,
    /** How an agent stands, as its provider says; `down` when it can't be reached. */
    status: agentStatus,
    makerOf,
    /** `agent.control`'s `creatable` of one of `agentProviders`, made once, as given. */
    creatables: (provider: { call: Agents }) => provider.call.creatable({}),
    /** The agent's own provider's `models`, made once, as given. */
    models: (input: Parameters<Agents["models"]>[0]) => makerOf(input.agent).models(input),
    /** The agent's own provider's `setModel`, made once, as given. */
    setModel: (input: Parameters<Agents["setModel"]>[0]) => makerOf(input.agent).setModel(input),
    start: startAgent,
    stop: stopAgent,
    removeAgent,
    providersChanged,
    baseOf,
    baseProviderNamed,
  };
}

export type AgentEnd = ReturnType<typeof createAgentEnd>;
