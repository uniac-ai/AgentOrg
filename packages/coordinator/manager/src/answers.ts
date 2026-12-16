/**
 * Management's answers to the person's page: `agents@1`, `agents@2`, `connections@1` and `skills@1`,
 * of the management set, with its records and nothing more. It takes nothing of management's other
 * parts: what it calls of them, the hub end's, the agent end's and the capability end's calls and the
 * build's, it is handed.
 *
 * Whoever calls management is let through a gate: the person, or another program. An agent is
 * refused there, and comes through its control's tools instead, which call these as it once their
 * own checks are done. A change the person makes to an agent is kept in the control log, as
 * control's are.
 */
import {
  type Arguments,
  agents,
  type agents2,
  type ConnectionOrigin,
  connections,
  type creation,
  type FieldValues,
  type HeldCapability,
  type LiveSurface,
  type Problem,
  skills,
  type Template,
  type Template2,
  type Unit,
  type unitProvider,
} from "@agentorg/interfaces";
import { type Export, type Log, Refused, type Slot } from "@agentorg/sdk";
import type { z } from "zod";
import type { BaseOffer, Choice } from "./agent.js";
import type { ComputerAccess } from "./computers.js";
import { schemaOf, secretsSchemaOf, settle, slotFieldOf } from "./form.js";
import {
  type Activity,
  AGENTS_UNIT,
  type AgentCalls,
  type AgentRecord,
  CONNECTION_UNIT,
  CONTROL_ROOT,
  keysOf,
  known,
  MAX_MESSAGE,
  MCP_HOW,
  MCP_UNIT,
  type Offer,
  offerNamed,
  type Records,
  type StackInput,
  type UnitRecord,
} from "./records.js";

type Origin = z.infer<typeof ConnectionOrigin>;
type TheAgent = z.infer<typeof AgentRecord>;
type TheRecords = z.infer<typeof Records>;
type TheUnitRecord = z.infer<typeof UnitRecord>;
type TheTemplate = z.infer<typeof Template>;
type TheProblem = z.infer<typeof Problem>;
type Values = z.infer<typeof FieldValues>;
type CheckInput = Parameters<AgentCalls["check"]>[0];
/** How a unit's instance stands, as its provider says. */
type Stands = Awaited<ReturnType<Slot<typeof unitProvider>["call"]["status"]>>;
type Methods = (typeof agents)["methods"];
/** What `agents@1`'s method is given, as checked, and what it answers. */
type In<M extends keyof Methods> = z.output<Methods[M]["input"]>;
type Out<M extends keyof Methods> = z.input<Methods[M]["output"]>;
type AgentHandlers = Parameters<Export<typeof agents>["implement"]>[0];
type Agents2Handlers = Parameters<Export<typeof agents2>["implement"]>[0];
type CreationHandlers = Parameters<Export<typeof creation>["implement"]>[0];
type ConnectionsHandlers = Parameters<Export<typeof connections>["implement"]>[0];
type SkillsHandlers = Parameters<Export<typeof skills>["implement"]>[0];
type Json = z.infer<typeof Arguments>[string];
type Held = z.infer<typeof HeldCapability>;
/** How a mount stands, as its provider says it. */
type Stood = { state: Held["state"]; detail?: string };
/** A provider exposed to management now, as an end lists it: what else it holds is the end's. */
type Listed = { actor: string };
/** What a skill says of itself. */
type Entry = Omit<Out<"get">["skills"][number], "instance">;

/** Who a control call is made as, when it isn't on an agent's own behalf. */
const PERSON_CALLER = "person";
type Handler = (input: unknown, context: { caller: string }) => unknown;
/**
 * How long `agents list` waits, at most, for the creations under way when it is asked, so that a
 * read caused by a new agent's Actor being made or connected lists the agent. 5 s is the page's own
 * interval between reads of its agents; a longer wait would hold every reader of `list`, the
 * person's command and an agent's control tools among them.
 */
const LIST_WAIT_MS = 5000;
/** What one agent may add of its own, at most. */
const AGENT_CONNECTIONS = 16;
const AGENT_SKILLS = 32;
const AGENT_SKILL_BYTES = 1024 * 1024;
/** How many templates one agent may save. */
const AGENT_TEMPLATES = 32;
const MAX_PROBLEMS = 256;
/** The slot a connection is made for by the person: no agent has it yet, so it names nothing. */
const PERSON_SLOT = "tools";

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

/**
 * The control unit's name for a change the person makes through `agents@1`, so the control log
 * reads one set of names; none for a call that changes no agent. A creation is named by its
 * template, as control names one; one from a stack alone is `agent_create`.
 */
function changeOf(method: string, input: Record<string, unknown>): string | undefined {
  const stack = input.stack as { template?: string } | undefined;
  const template = typeof input.template === "string" ? input.template : stack?.template;
  switch (method) {
    case "create":
      return template ? `create_${template}` : "agent_create";
    case "start":
    case "stop":
    case "remove":
      return `agent_${method}`;
    case "addUnit":
      return "agent_add_unit";
    case "removeUnit":
      return "agent_remove_unit";
    case "mount":
      return "agent_mount";
    case "unmount":
      return "agent_unmount";
    case "expose":
      return "connection" in input ? "connection_expose" : "skill_expose";
    case "unexpose":
      return "slot" in input ? "connection_unexpose" : "skill_unexpose";
  }
  return undefined;
}

/** The secret values a call carries, in any `secrets` within its input. */
function secretsIn(value: unknown, found: string[] = []): string[] {
  if (Array.isArray(value)) for (const one of value) secretsIn(one, found);
  else if (value && typeof value === "object")
    for (const [key, inner] of Object.entries(value))
      if (key === "secrets" && inner && typeof inner === "object")
        found.push(...Object.values(inner).filter((one): one is string => typeof one === "string"));
      else secretsIn(inner, found);
  return found;
}
/** A skill's or connection's `instance`: the unit of its stack that gave it, if one did. */
const withInstance = (instance: string | undefined) => (instance ? { instance } : {});

export interface AnswerParts<A extends Listed, U extends Listed> {
  /** Management's own Actor. */
  self: string;
  /** How long `agents list` waits, at most, for the creations under way. For tests. */
  listWaitMs?: number;
  /** Templates of capabilities the app ships, which `agents@2` offers as capabilities. */
  capabilityTemplates?: z.infer<typeof Template2>[];
  records: TheRecords;
  save(): void;
  /** Agents being made, which reach these only through their control unit too. */
  creating: { has(agent: string): boolean };
  recordOf(agent: string): TheAgent;
  /** The caller when it's an agent. */
  agentOf(caller: string): string | undefined;
  /** Whether the caller sees a skill: one an agent added is seen by it and the agents below it. */
  seesSkill(caller: string, name: string): boolean;
  /** Where a connection came from; refused `unknown` when management has none of that id. */
  originOf(connection: string): Origin;
  /** Drop what is kept of a connection. */
  forget(connection: string): void;
  /** Which unit made a connection, if one did. */
  unitMaking(connection: string): object | undefined;
  /** The skills: each kept, read, added and deleted here. */
  library: {
    has(name: string): boolean;
    entry(name: string): Entry | undefined;
    /** The name a skill's files give themselves; refused as `add` would refuse them. */
    nameOf(files: Record<string, string>): string;
    /** Add a skill, or replace the one of its name, whole; with `expected`, of that name only. */
    add(files: Record<string, string>, expected?: string): Entry;
    list(): Entry[];
    read(name: string, path?: string): string | undefined;
    /** Its files' paths. */
    paths(name: string): string[];
    remove(name: string): void;
  };
  /** A skill's files, read from a folder on this machine. */
  readSkillFolder(folder: string): Record<string, string>;
  /** The control log: a line kept, and its lines read. */
  activity: { add(entry: Activity): void; read(input: In<"activity">): Out<"activity"> };
  /** What every one of these answers; one that doesn't is logged and left out. */
  fromEach<T, R>(list: T[], read: (one: T) => Promise<R>): Promise<R[]>;
  log: Log;
  /** The hub end's calls it makes. */
  hubEnd: {
    computers?: ComputerAccess;
    /** An Actor's name on the Hub. */
    nameOf(actor: string): Promise<string>;
    /** The connections a living agent has now, each as its slot and provider. */
    toolsOf(agent: string): Promise<{ slot: string; provider: string }[]>;
    /** The Actors that aren't closed, by id. */
    openActors(): Promise<ReadonlyMap<string, { name: string }>>;
    /** Expose a connection's tools to an agent; it gives the slot. */
    exposeConnection(agent: string, connection: string, as?: string): Promise<string>;
    /** `hub.grants@1`'s `unexpose`, made once, as given. */
    unexpose(input: { to: string; slot: string }): Promise<unknown>;
    /** `hub.actors@1`'s `close`, made once, as given. */
    closeActor(input: { actorId: string }): Promise<unknown>;
    /** For undoing: whatever the provider says, the thing goes. */
    closing(what: string, remove: () => Promise<void>): Promise<void>;
  };
  /** The agent end's calls it makes. */
  agentEnd: {
    /** The agent providers exposed to management now. */
    agentProviders(): A[];
    /** What one of them offers to create, as it says. */
    creatables: (provider: A) => Promise<{ creatables: BaseOffer[] }>;
    /** How an agent stands, as its provider says; `down` when it can't be reached. */
    status(
      agent: string,
      provider: string,
    ): Promise<Out<"get">["status"] & { mounted?: Out<"get">["composition"] }>;
    start(agent: string): Promise<Out<"start">>;
    stop(agent: string): Promise<Out<"stop">>;
    /** The agent's own provider's `models` and `setModel`, each made once, as given. */
    models(input: In<"models">): Promise<Out<"models">>;
    setModel(input: In<"setModel">): Promise<Out<"setModel">>;
    /** What is mounted on the agent changed: give its provider its list. Settles once answered. */
    changed(agent: string): Promise<void>;
    /** A stack's base: what its provider offers to create, as it says. */
    baseOf(base: StackInput["base"], choice?: Choice): Promise<{ creatable: BaseOffer }>;
    /** The agent provider of that name on the Hub. */
    baseProviderNamed(name: string): Promise<string>;
  };
  /** The capability end's calls it makes. */
  capabilityEnd: {
    /** The unit providers exposed to management now. */
    unitProviders(): U[];
    /** How a unit's instance stands, as its provider says: none while its provider isn't here. */
    statusOf(unit: TheUnitRecord): Promise<Stands | undefined>;
    /** One of them's `live`, made once, as given. */
    live: (
      provider: U,
      input: { instance: string; surface: In<"live">["surface"]; mode: In<"live">["mode"] },
    ) => Promise<Out<"live">>;
    /** One of them's `units`, made once: what it offers, the kinds of connection among them. */
    kinds: (provider: U) => Promise<{ units: z.infer<typeof Unit>[] }>;
    /** One of them's `apply`, made once, as given. */
    makeConnection: (
      provider: U,
      input: {
        unit: string;
        values: z.infer<typeof FieldValues>;
        secrets: Record<string, string>;
        needs: Record<string, never>;
        agent: string;
        name: string;
      },
    ) => Promise<{ instance: string; connections: { connection: string; target: string }[] }>;
    /** One of them's `remove`, made once, as given. */
    removeInstance: (provider: U, input: { instance: string }) => Promise<unknown>;
    /** Remove a connection through its provider; one that has lost it leaves only the Actor. */
    removeConnection(connection: string, provider: string): Promise<void>;
    /** What the capability providers offer now, each naming its provider. */
    offered(): Promise<Out<"capabilities">["capabilities"]>;
    /** How a connection stands, as its provider says; one exposed by hand, as the Hub says. */
    connectionStatus(connection: string): Promise<Out<"get">["mcp"][number]["status"]>;
    /** How each mount a provider outside the agent made stands, by its mount. */
    outside(agent: string, record: TheAgent): Promise<Map<string, Stood>>;
    /** What was mounted on the agent, each with its state and what is mounted under it. */
    tree(
      record: TheAgent,
      held: Held[] | undefined,
      outside: Map<string, Stood>,
    ): Out<"get">["mounted"];
    unmount(input: In<"unmount">): Promise<Out<"unmount">>;
  };
  /** The build's calls it makes. */
  build: {
    /** Every unit on offer now; a provider that doesn't answer offers none. */
    catalog(): Promise<Offer[]>;
    /** The templates: those shipped, each in its place where one is saved under its id. */
    allTemplates(): TheTemplate[];
    /** A unit's own logic on what was filled in; one that can't say is a problem. */
    unitProblems(offer: Offer, values: Values, secrets: string[]): Promise<TheProblem[]>;
    /** Place a stack's units on an agent whose creatable gives it the capability `itself`, if one. */
    plan(
      units: StackInput["units"],
      reach: undefined,
      itself?: string,
    ): Promise<{ problems: (TheProblem & { unit: number })[] }>;
    /** Place a unit on a living agent. */
    placeOnAgent(
      input: Exclude<CheckInput, { stack: unknown }>,
    ): Promise<{ problems: TheProblem[] }>;
    /** Keep what a unit says one of its instances is today; one that fails is logged. */
    keep(agent: string, unit: TheUnitRecord, now: NonNullable<Stands["now"]>): Promise<void>;
    create(
      input: In<"create">,
      caller: string,
      child?: undefined,
      choice?: Choice,
    ): Promise<Out<"create">>;
    /** One change to an agent at a time. */
    serial<T>(agent: string, work: () => T | Promise<T>): Promise<T>;
    addUnit(input: In<"addUnit">, caller: string): Promise<Out<"addUnit">>;
    removeUnit(input: In<"removeUnit">): Promise<Out<"removeUnit">>;
    /** Have agents reach the agents their control lets them: those `which` says, or all. */
    reachAgents(which?: (reached: string, holder: string) => boolean): Promise<void>;
    /** Settles once each creation under way now has ended, or after `ms`. */
    created(ms: number): Promise<void>;
    /** Whether a skill or slot of the agent's came with a unit. */
    fromUnit(record: TheAgent, given: { slot: string } | { skill: string }): boolean;
    /** Control's arguments: the JSON Schema of its AgentOrg control unit's form. */
    controlSchema(): Promise<unknown>;
  };
  /** Remove an agent whole: its units and connections first. */
  removeWhole(agent: string): Promise<Out<"remove">>;
  /** Mount a capability through its provider; once control is mounted, the agent reaches agents. */
  mount(
    input: { agent: string; provider: string; capability: string; arguments: Record<string, Json> },
    by: string,
  ): Promise<Out<"mount">>;
  /** Mount a template of capabilities, the same way. */
  mountTemplate(
    input: { agent: string; template: z.infer<typeof Template2>; arguments: Record<string, Json> },
    by: string,
  ): Promise<Out<"mount">>;
}

/**
 * Management's answers for one Hub connection: `agents@1`'s, `agents@2`'s, `connections@1`'s and
 * `skills@1`'s handlers, each to be implemented as it is, and the gate's two ends, which control and
 * its offers call.
 */
export function createAnswers<A extends Listed, U extends Listed>(parts: AnswerParts<A, U>) {
  const {
    self,
    listWaitMs,
    capabilityTemplates,
    records,
    save,
    creating,
    recordOf,
    agentOf,
    seesSkill,
    originOf,
    forget,
    unitMaking,
    library,
    readSkillFolder,
    activity,
    fromEach,
    log,
    hubEnd,
    agentEnd,
    capabilityEnd,
    build,
    removeWhole,
  } = parts;
  const {
    agentProviders,
    changed,
    status: agentStatus,
    start: startAgent,
    stop: stopAgent,
    baseOf,
    baseProviderNamed,
  } = agentEnd;
  const {
    unitProviders,
    offered,
    connectionStatus,
    kinds,
    makeConnection,
    removeInstance,
    removeConnection,
  } = capabilityEnd;
  const { catalog, allTemplates, unitProblems, plan, placeOnAgent, keep } = build;
  /** Keep a line of the control log. Its failure is its own: it never fails what it records. */
  const note = (entry: Activity) => {
    try {
      activity.add(entry);
    } catch {
      // Nothing else to do.
    }
  };

  const parentOf = ({ parent }: z.infer<typeof AgentRecord>) =>
    parent
      ? {
          parent: {
            ...parent,
            ...(records.agents[parent.agent] ? {} : { gone: true as const }),
          },
        }
      : {};
  const withControl = async <T extends { id: string; arguments: unknown }>(all: T[]) => {
    const schema = all.some((one) => one.id === CONTROL_ROOT)
      ? await build.controlSchema()
      : undefined;
    return all.map((one) =>
      one.id === CONTROL_ROOT && schema ? { ...one, arguments: schema as never } : one,
    );
  };

  /** The person's own handlers, which an agent's control tools call after their checks. */
  const personHandlers: Partial<
    Record<"agents" | "connections" | "skills", Record<string, Handler>>
  > = {};
  // Held to the interface's own input, as the person's calls are by the Hub.
  const person = async (
    iface: "agents" | "connections" | "skills",
    method: string,
    input: object,
    caller = PERSON_CALLER,
  ) => {
    const handler = personHandlers[iface]?.[method];
    const spec = (
      { agents, connections, skills }[iface].methods as Record<string, { input: z.ZodType }>
    )[method];
    if (!handler || !spec) throw new Refused("unimplemented", `${iface} has no ${method}.`);
    return handler(spec.input.parse(input), { caller });
  };
  /** Calls an agent's control tools make as the agent, once their own checks are done. */
  const byControl = new WeakSet<object>();
  /**
   * Those who call management: the person, or another program. An agent comes through its
   * control's tools instead, which call these as it.
   */
  const personOnly = <H>(name: keyof typeof personHandlers | "creation", handlers: H): H => {
    const held = handlers as Record<string, Handler>;
    if (name !== "creation") personHandlers[name] = held;
    return Object.fromEntries(
      Object.entries(held).map(([method, handler]) => [
        method,
        async (input: unknown, context: { caller: string }) => {
          if (name === "creation" && context.caller !== PERSON_CALLER)
            throw new Refused("forbidden", "Only the person can choose an execution provider.");
          if (
            !byControl.has(context) &&
            (records.agents[context.caller] || creating.has(context.caller))
          )
            throw new Refused("forbidden", "An agent reaches this through its control unit.");
          // The person's own change to an agent is kept in the control log, as control's
          // are; control's own calls reach these handlers directly, and are logged there.
          const asked = (
            name === "creation" && method === "create"
              ? (input as { request: unknown }).request
              : input
          ) as Record<string, unknown>;
          const tool =
            name === "agents" || name === "creation" ? changeOf(method, asked) : undefined;
          if (!tool) return handler(input, context);
          const about = typeof asked.agent === "string" ? asked.agent : undefined;
          const { caller } = context;
          try {
            const output = (await handler(input, context)) as {
              agent?: unknown;
              problems?: { message: string }[];
            };
            const target = about ?? (typeof output?.agent === "string" ? output.agent : undefined);
            // A mount whose arguments didn't fit made nothing: it was refused.
            if (output?.problems)
              note({
                caller,
                tool,
                outcome: "refused",
                ...(target ? { target } : {}),
                reason: output.problems
                  .map((one) => one.message)
                  .join(" ")
                  .slice(0, 2000),
              });
            else note({ caller, tool, outcome: "done", ...(target ? { target } : {}) });
            return output;
          } catch (error) {
            note({
              caller,
              tool,
              outcome: "refused",
              ...(about ? { target: about } : {}),
              // A provider's refusal may echo what it was given: no secret is kept.
              reason: secretsIn(input)
                .filter((secret) => secret.length > 0)
                .reduce((text, secret) => text.split(secret).join("…"), messageOf(error))
                .slice(0, 2000),
            });
            throw error;
          }
        },
      ]),
    ) as never;
  };
  /** `agents@1` as it answers, a change kept in the control log: what control's tools call. */
  let answering: Record<string, Handler> = {};
  /** `agents@1`'s own handler of `method`, called as control's offers call it: through the gate. */
  const asControl =
    (method: string) =>
    async (input: unknown, { caller }: { caller: string }) => {
      const handler = answering[method];
      if (!handler) throw new Refused("unimplemented", `agents has no ${method}.`);
      const context = { caller };
      byControl.add(context);
      return handler(input, context);
    };

  /**
   * A template without the units that can't be had now: those whose own check finds a problem
   * with the values the template gives, as `check` would report it, and those that need one of
   * them. A unit not on offer now, or whose values its form doesn't take, stays: creating says why.
   */
  const withoutWhatCantBeHad = async (
    template: TheTemplate,
    offers: Offer[],
  ): Promise<TheTemplate> => {
    const cant = new Set<number>();
    await Promise.all(
      template.units.map(async (unit, position) => {
        const offer = offers.find(
          (one) => one.providerName === unit.provider && one.unit.id === unit.unit,
        );
        if (!offer) return;
        const settled = settle(offer.unit.form, unit.values ?? {}, []);
        if (settled.problems.length) return;
        if ((await unitProblems(offer, settled.values, settled.secrets)).length) cant.add(position);
      }),
    );
    if (!cant.size) return template;
    // What needs a unit that goes, goes with it.
    for (let more = true; more; ) {
      more = false;
      for (const [position, unit] of template.units.entries())
        if (!cant.has(position) && Object.values(unit.needs ?? {}).some((one) => cant.has(one))) {
          cant.add(position);
          more = true;
        }
    }
    const kept = [...template.units.keys()].filter((position) => !cant.has(position));
    return {
      ...template,
      units: kept.map((position) => {
        const unit = template.units[position] as TheTemplate["units"][number];
        if (!unit.needs) return unit;
        const needs = Object.fromEntries(
          Object.entries(unit.needs).map(([kind, one]) => [kind, kept.indexOf(one)]),
        );
        return { ...unit, needs };
      }),
    };
  };

  const DOWN = { state: "down" as const, detail: "Its provider can't be reached." };

  /**
   * The agent's stack, top to bottom, as providers made it, and which unit gave each skill and
   * slot: none for one the person exposed.
   */
  const read = async (agent: string, record: TheAgent) => {
    const tools = await hubEnd.toolsOf(agent);
    const instanceOfSkill = (name: string) =>
      record.units.find((unit) => unit.skills.includes(name))?.instance;
    const instanceOfSlot = (slot: string) =>
      record.units.find((unit) => unit.connections.some((one) => one.slot === slot))?.instance;
    const units = await Promise.all(
      record.units.map(async (unit) => {
        let status: {
          state: "connecting" | "connected" | "down";
          detail?: string;
          surfaces?: z.infer<typeof LiveSurface>[];
        } = DOWN;
        try {
          const [child] = unit.connections;
          const answer = hubEnd.computers?.family(unit.provider)
            ? child && hubEnd.computers.held(unit.provider, child.connection, agent, child.slot)
              ? { state: "connected" as const, connections: [], detail: undefined }
              : undefined
            : await capabilityEnd.statusOf(unit);
          if (answer && "now" in answer && answer.now) await keep(agent, unit, answer.now);
          if (answer)
            status = {
              state: answer.state,
              ...(answer.detail ? { detail: answer.detail } : {}),
              ...("surfaces" in answer && answer.surfaces ? { surfaces: answer.surfaces } : {}),
            };
        } catch (error) {
          log.warn(`A unit's status: ${messageOf(error)}`);
        }
        return {
          instance: unit.instance,
          ...(unit.viaMcp
            ? {
                provider: self,
                unit: MCP_UNIT,
                title: "MCP",
                values: { [MCP_HOW]: unit.unit, ...unit.values },
              }
            : {
                provider: unit.provider,
                unit: unit.unit,
                title: unit.title,
                values: unit.values,
              }),
          needs: unit.needs,
          status,
        };
      }),
    );
    // What it holds, from the record alone: no unit is asked, and nothing of how it stands.
    // Without its Actor's id: a page reaches it by the person's slots, which are in it.
    // Its own has no `from` for a page: no unit made it.
    const capabilities = record.capabilities.map((kept) => {
      const { from, ...held } = known(kept);
      return from === agent ? held : { ...held, from };
    });
    return { units, tools, instanceOfSkill, instanceOfSlot, capabilities };
  };

  const available = async () =>
    (
      await fromEach(agentProviders(), async (provider) =>
        (
          await agentEnd.creatables(provider)
        ).creatables.map((one) => ({ ...one, provider: provider.actor })),
      )
    ).flat();
  // Published interfaces show the first definition of each maker/runtime, without the choice.
  const defaults = async () => {
    const seen = new Set<string>();
    return (await available()).flatMap(({ choice: _, ...base }) => {
      const key = `${base.provider}/${base.id}`;
      if (seen.has(key)) return [];
      seen.add(key);
      return [base];
    });
  };
  const units = async () => {
    const [bases, offers] = await Promise.all([defaults(), catalog()]);
    const actors = await hubEnd.openActors();
    return {
      bases: bases.flatMap((base) => {
        const maker = actors.get(base.provider);
        return maker ? [{ ...base, providerName: maker.name }] : [];
      }),
      // What the MCP unit stands for isn't listed apart from it.
      units: offers
        .filter(({ unit, provider }) =>
          provider === self ? unit.id !== CONNECTION_UNIT : !slotFieldOf(unit),
        )
        .map(({ unit, provider, providerName }) => ({ ...unit, provider, providerName })),
    };
  };
  /**
   * Each template, with `shipped` on one the app ships: one that is not a saved one. One the app
   * ships comes without the units that can't be had now, as each unit's own check says, so a
   * stack drafted from it can be made; a saved one is as it was saved.
   */
  const templates = async () => {
    const listed = allTemplates();
    const offers = listed.some((one) => one !== records.templates[one.id]) ? await catalog() : [];
    return {
      templates: await Promise.all(
        listed.map(async (one) =>
          one === records.templates[one.id]
            ? one
            : { ...(await withoutWhatCantBeHad(one, offers)), shipped: true as const },
        ),
      ),
    };
  };
  /** With `agent`, it's that agent's own: it replaces nothing, and starts no program. */
  const saveTemplate = async (template: TheTemplate, agent?: string) => {
    if (agent && allTemplates().some((one) => one.id === template.id))
      throw new Refused("state", `There is a template ${template.id} already.`);
    if (
      agent &&
      Object.values(records.authors.templates).filter((one) => one === agent).length >=
        AGENT_TEMPLATES
    )
      throw new Refused("limit", `An agent can save at most ${AGENT_TEMPLATES} templates.`);
    await baseProviderNamed(template.base.provider);
    const offers = await catalog();
    for (const unit of template.units) {
      const { form } = offerNamed(offers, unit.provider, unit.unit).unit;
      // A way not on offer now has fields no one can tell are secret, so it can't be kept.
      const how = form.find((field) => field.id === MCP_HOW);
      if (unit.unit === MCP_UNIT && !how?.options?.some((one) => one.value === unit.values?.how))
        throw new Refused("unknown", `${String(unit.values?.how)} isn't on offer now.`);
      for (const field of form) {
        if (field.value === "secret" && unit.values?.[field.id] !== undefined)
          throw new Refused("invalid", `${field.title} is a secret: a template holds none.`);
        if (agent && field.authority === "runs" && unit.values?.[field.id] !== undefined)
          throw new Refused("invalid", `An agent's template can't say what ${field.title} runs.`);
      }
    }
    records.templates[template.id] = template;
    // Saved by the person, it's the person's, whoever saved it first.
    if (agent) records.authors.templates[template.id] = agent;
    else delete records.authors.templates[template.id];
    save();
    return {};
  };
  const removeTemplate = ({ id }: { id: string }, agent?: string) => {
    if (!records.templates[id] || (agent && records.authors.templates[id] !== agent))
      throw new Refused("unknown", `No saved template ${id}.`);
    delete records.templates[id];
    delete records.authors.templates[id];
    save();
    return {};
  };

  const check = async (input: CheckInput, choice?: Choice) => {
    const problems: (TheProblem & { unit?: number })[] = [];
    if ("stack" in input) {
      const based = await baseOf(input.stack.base, choice).catch((error) => {
        problems.push({ message: messageOf(error).slice(0, MAX_MESSAGE) });
        return undefined;
      });
      const own = based?.creatable.capability?.id;
      if (
        choice &&
        based?.creatable.asks.some(
          (ask) => !ask.optional && !Object.hasOwn(input.stack.base.answers ?? {}, ask.id),
        )
      )
        problems.push({ message: "A required answer is missing." });
      problems.push(...(await plan(input.stack.units, undefined, own)).problems);
    } else problems.push(...(await placeOnAgent(input)).problems);
    return { problems: problems.slice(0, MAX_PROBLEMS) };
  };

  const creationAnswering = personOnly<CreationHandlers>("creation", {
    async catalog() {
      const rows = await available();
      const actors = await hubEnd.openActors();
      return {
        bases: rows.flatMap((row) => {
          const maker = actors.get(row.provider);
          const executor = actors.get(row.choice.executor);
          return maker && executor
            ? [{ ...row, providerName: maker.name, executorName: executor.name }]
            : [];
        }),
      };
    },
    check: ({ choice, stack }) => check({ stack }, choice),
    create: ({ choice, request }, { caller }) => build.create(request, caller, undefined, choice),
  });
  const agentsAnswering = personOnly<AgentHandlers>("agents", {
    capabilities: async () => ({ capabilities: await withControl(await offered()) }),
    creatable: async () => ({ creatables: await defaults() }),
    providers: async () => ({
      providers: await Promise.all(
        agentProviders().map(async ({ actor }) => ({
          provider: actor,
          name: await hubEnd.nameOf(actor),
        })),
      ),
    }),

    units: () => units(),
    templates: () => templates(),
    saveTemplate: (template, { caller }) => saveTemplate(template, agentOf(caller)),
    removeTemplate: (input, { caller }) => removeTemplate(input, agentOf(caller)),
    check: (input) => check(input),
    create: (input, { caller }) => build.create(input, caller),
    async addUnit(input, { caller }) {
      const add = (provider: string) =>
        build.serial(input.agent, () =>
          build.addUnit({ ...input, unit: { ...input.unit, provider } }, caller),
        );
      const added = await (hubEnd.computers?.run(
        input.unit.provider,
        input.agent,
        caller,
        build.serial,
        add,
      ) ?? add(input.unit.provider));
      // An agents unit added reaches the agents it may talk to.
      if (input.unit.unit === AGENTS_UNIT)
        await build.reachAgents((_, holder) => holder === input.agent);
      return added;
    },
    removeUnit: (input, { caller }) =>
      build.serial(input.agent, () => {
        const unit = recordOf(input.agent).units.find((item) => item.instance === input.instance);
        if (unit && caller !== PERSON_CALLER) hubEnd.computers?.exclude(unit.provider);
        return build.removeUnit(input);
      }),
    activity: (input) => activity.read(input),
    async live({ agent, instance, surface, mode }) {
      const record = recordOf(agent);
      const unit = record.units.find((one) => one.instance === instance);
      // A capability mounted through management, by its mount: what its provider made is
      // opened through the provider's `live`, under the id it gave the mount, as a unit's is.
      const mount = record.mounted.find((one) => one.mounted === instance && one.made);
      const made = unit
        ? { provider: unit.provider, instance: unit.providerInstance }
        : mount && { provider: mount.provider, instance: mount.providerMounted };
      if (!made || made.provider === self)
        throw new Refused("unknown", `${agent} has nothing like that to open live.`);
      const provider = unitProviders().find((one) => one.actor === made.provider);
      if (!provider) throw new Refused("not_connected", "Its provider can't be reached now.");
      return capabilityEnd.live(provider, { instance: made.instance, surface, mode });
    },

    async list() {
      // An agent being made is listed once it is made, or not at all if it is undone.
      await build.created(listWaitMs ?? LIST_WAIT_MS);
      const actors = await hubEnd.openActors();
      return {
        agents: await Promise.all(
          Object.entries(records.agents).flatMap(([agent, record]) => {
            const actor = actors.get(agent);
            return actor
              ? [
                  agentStatus(agent, record.provider).then(({ state, detail }) => ({
                    agent,
                    name: actor.name,
                    status: { state, ...(detail ? { detail } : {}) },
                    provider: record.provider,
                    creatable: record.creatable,
                    ...(record.purpose ? { purpose: record.purpose } : {}),
                    ...(record.avatar ? { avatar: record.avatar } : {}),
                    ...(record.template ? { template: record.template } : {}),
                    ...parentOf(record),
                  })),
                ]
              : [];
          }),
        ),
      };
    },
    async get({ agent }) {
      const record = recordOf(agent);
      const { units, tools, instanceOfSkill, instanceOfSlot, capabilities } = await read(
        agent,
        record,
      );
      const [name, { mounted: held, ...status }, mcp, outside] = await Promise.all([
        hubEnd.nameOf(agent),
        agentStatus(agent, record.provider),
        Promise.all(
          tools.map(async (b) => ({
            slot: b.slot,
            connection: b.provider,
            ...(records.connections[b.provider]
              ? { origin: records.connections[b.provider] as Origin }
              : {}),
            status: await connectionStatus(b.provider),
            ...withInstance(instanceOfSlot(b.slot)),
          })),
        ),
        capabilityEnd.outside(agent, record),
      ]);
      return {
        agent,
        name,
        status,
        provider: record.provider,
        creatable: record.creatable,
        ...(record.purpose ? { purpose: record.purpose } : {}),
        ...(record.avatar ? { avatar: record.avatar } : {}),
        ...(record.template ? { template: record.template } : {}),
        ...parentOf(record),
        instructions: record.instructions,
        skills: record.skills.flatMap((skill) => {
          const entry = library.entry(skill);
          return entry ? [{ ...entry, ...withInstance(instanceOfSkill(skill)) }] : [];
        }),
        mcp,
        units,
        capabilities,
        mounted: capabilityEnd.tree(record, held, outside),
        // Everything it is made of, as the agent says it, while it can be asked.
        ...(held ? { composition: held } : {}),
      };
    },
    start: ({ agent }) => startAgent(agent),
    stop: ({ agent }) => stopAgent(agent),
    models: ({ agent }) => agentEnd.models({ agent }),
    setModel: (input) => agentEnd.setModel(input),
    expose: (input, { caller }) =>
      build.serial(input.agent, async () => {
        const record = recordOf(input.agent);
        if ("connection" in input)
          return {
            slot: await hubEnd.exposeConnection(input.agent, input.connection, input.as),
          };
        if (!library.has(input.skill) || !seesSkill(caller, input.skill))
          throw new Refused("unknown", `Management has no skill ${input.skill}.`);
        // The person giving an agent's skill to anyone shares it: it's the person's now.
        if (!agentOf(caller)) delete records.authors.skills[input.skill];
        if (!record.skills.includes(input.skill)) {
          record.skills.push(input.skill);
          save();
          await changed(input.agent);
        }
        return {};
      }),
    unexpose: (input) =>
      build.serial(input.agent, async () => {
        const record = recordOf(input.agent);
        if (build.fromUnit(record, input))
          throw new Refused("state", "This came with a unit: remove the unit.");
        if ("slot" in input) {
          await hubEnd.unexpose({ to: input.agent, slot: input.slot });
          return {};
        }
        if (record.skills.includes(input.skill)) {
          record.skills = record.skills.filter((skill) => skill !== input.skill);
          save();
          await changed(input.agent);
        }
        return {};
      }),
    /** Units and connections go first: if one can't, the agent is still here to be tried again. */
    remove: ({ agent }) => removeWhole(agent),
    mount: (input, { caller }) => parts.mount(input, caller),
    unmount: (input) => capabilityEnd.unmount(input),
  });
  answering = agentsAnswering as Record<string, Handler>;

  /**
   * `agents@2`: an agent made empty and what is mounted on it, each call answered the same,
   * whoever calls. What it carries over from `agents@1` is answered by the same handlers.
   */
  const first = personHandlers.agents as Record<
    string,
    (input: unknown, info: { caller: string }) => Promise<unknown>
  >;
  /** The `agents@1` handler of a method, which `agents@2` answers the same. */
  const handlerOf = (method: string) => {
    const handler = first[method];
    if (!handler) throw new Refused("unimplemented", `agents@1 has no ${method}.`);
    return handler;
  };
  const carried = (method: string) => (input: unknown, info: { caller: string }) =>
    handlerOf(method)(input, info) as never;
  const shippedTemplates = capabilityTemplates ?? [];
  /** The templates of capabilities: those shipped, each in its place where one is saved under its id. */
  const templateList = () => {
    const saved = records.capabilityTemplates;
    return [
      ...shippedTemplates.map((one) => saved[one.id] ?? { ...one, shipped: true as const }),
      ...Object.values(saved).filter((one) => !shippedTemplates.some(({ id }) => id === one.id)),
    ];
  };
  /** Each provider's name on the Hub, by its id. */
  const namesOf = async (listed: { provider: string }[]) =>
    new Map(
      await Promise.all(
        [...new Set(listed.map(({ provider }) => provider))].map(
          async (actor) => [actor, await hubEnd.nameOf(actor)] as const,
        ),
      ),
    );
  /**
   * A template as a capability management offers: its arguments have one property for each
   * capability it lists, by key, that capability's own arguments, needing only what the
   * template leaves empty. None while something it lists isn't on offer.
   */
  const asCapability = (
    template: z.infer<typeof Template2>,
    listed: { id: string; provider: string; arguments: Record<string, Json> }[],
    names: Map<string, string>,
  ) => {
    const keys = keysOf(template);
    const properties: Record<string, Json> = {};
    const required: string[] = [];
    for (const [at, one] of template.capabilities.entries()) {
      const defined = listed.find(
        ({ id, provider }) => id === one.capability && names.get(provider) === one.provider,
      );
      if (!defined) return undefined;
      const key = keys[at] as string;
      const needs = (Array.isArray(defined.arguments.required) ? defined.arguments.required : [])
        .map(String)
        .filter((name) => one.arguments[name] === undefined);
      properties[key] = { ...defined.arguments, required: needs };
      if (needs.length) required.push(key);
    }
    return {
      id: template.id,
      title: template.title,
      description: template.description,
      arguments: { type: "object" as const, properties, required, additionalProperties: false },
      provider: self,
    };
  };
  const agents2Answering: Agents2Handlers = {
    async create({ name, purpose, avatar }, { caller }) {
      // On the agents' executor: what every agent holds, and nothing mounted.
      const [base] = await available();
      if (!base) throw new Refused("not_connected", "No agent provider is connected.");
      return build.create(
        {
          stack: { base: { provider: base.provider, creatable: base.id }, units: [] },
          name,
          ...(purpose ? { purpose } : {}),
          ...(avatar ? { avatar } : {}),
        } as never,
        caller,
        undefined,
        base.choice,
      );
    },
    remove: ({ agent }) => removeWhole(agent),
    async list(input, info) {
      const { agents: listed } = (await handlerOf("list")(input, info)) as {
        agents: Record<string, unknown>[];
      };
      return {
        agents: listed.map(({ creatable: _, template: __, ...one }) => one) as never,
      };
    },
    async get(input, info) {
      const {
        creatable: _,
        template: __,
        units: ___,
        mounted = [],
        ...rest
      } = (await handlerOf("get")(input, info)) as Record<string, unknown> & {
        mounted?: unknown[];
        composition?: z.infer<typeof HeldCapability>[];
      };
      // Each mounted as a template's names the template's mount.
      const { agent } = input as { agent: string };
      const parents = new Map(
        recordOf(agent).mounted.flatMap(({ mounted: id, parent }) =>
          parent ? [[id, parent] as const] : [],
        ),
      );
      return {
        ...rest,
        mounted: (mounted as { mounted: string }[]).map((one) => {
          const parent = parents.get(one.mounted);
          return parent ? { ...one, parent } : one;
        }),
      } as never;
    },
    async capabilities() {
      const listed = await withControl(await offered());
      const names = await namesOf(listed);
      return {
        capabilities: [
          ...listed,
          ...templateList().flatMap((template) => {
            const offer = asCapability(template, listed, names);
            return offer ? [offer] : [];
          }),
        ],
      };
    },
    mount(input, { caller }) {
      if (input.provider !== self) return parts.mount(input, caller);
      const template = templateList().find((one) => one.id === input.capability);
      if (!template)
        throw new Refused("unknown", `Management offers no template ${input.capability}.`);
      return parts.mountTemplate(
        { agent: input.agent, template, arguments: input.arguments },
        caller,
      );
    },
    unmount: (input) => capabilityEnd.unmount(input),
    templates: () => ({ templates: templateList() }),
    async saveTemplate(template) {
      // Never a secret: each it lists is looked up, to tell its secrets apart.
      const listed = await offered();
      const names = await namesOf(listed);
      for (const one of template.capabilities) {
        const defined = listed.find(
          ({ id, provider }) => id === one.capability && names.get(provider) === one.provider,
        );
        if (!defined)
          throw new Refused(
            "not_connected",
            `${one.provider} offers no ${one.capability} now, so its secrets can't be told apart.`,
          );
        const properties = defined.arguments.properties as Record<string, unknown> | undefined;
        const secret = Object.keys(one.arguments).find(
          (name) => (properties?.[name] as { secret?: unknown } | undefined)?.secret === true,
        );
        if (secret)
          throw new Refused(
            "forbidden",
            `A template never keeps a secret: ${one.capability}'s ${secret} is given as it is mounted.`,
          );
      }
      records.capabilityTemplates[template.id] = template;
      save();
      return {};
    },
    removeTemplate({ id }) {
      if (records.capabilityTemplates[id]) {
        delete records.capabilityTemplates[id];
        save();
        return {};
      }
      if (shippedTemplates.some((one) => one.id === id))
        throw new Refused("forbidden", "It came with the app: it can't be removed.");
      throw new Refused("unknown", `There is no template ${id}.`);
    },
    start: carried("start"),
    stop: carried("stop"),
    activity: carried("activity"),
    live: carried("live"),
    models: carried("models"),
    setModel: carried("setModel"),
    expose: carried("expose"),
    unexpose: carried("unexpose"),
  };

  const named = <T extends { actor: string }>(list: T[], actor: string, what: string) => {
    const found = list.find((one) => one.actor === actor);
    if (!found) throw new Refused("unknown", `${actor} isn't a connected ${what}.`);
    return found;
  };
  /** Delete a skill, and settle once each agent it was exposed to has been given that. */
  const dropSkill = (name: string) => {
    library.remove(name);
    delete records.copies[name];
    records.uncopied = records.uncopied.filter((one) => one !== name);
    const told: Promise<void>[] = [];
    for (const [agent, record] of Object.entries(records.agents))
      if (record.skills.includes(name)) {
        record.skills = record.skills.filter((skill) => skill !== name);
        for (const unit of record.units)
          unit.skills = unit.skills.filter((skill) => skill !== name);
        told.push(changed(agent));
      }
    return Promise.all(told);
  };

  const connectionsAnswering = personOnly<ConnectionsHandlers>("connections", {
    providers: async () => ({
      providers: (
        await fromEach(unitProviders(), async (provider) => ({
          provider: provider.actor,
          name: await hubEnd.nameOf(provider.actor),
          kinds: (
            await kinds(provider)
          ).units.flatMap((unit) => {
            const slot = slotFieldOf(unit);
            // One that builds a capability is for an agent to hold: not a kind to connect.
            if (!slot || unit.capability) return [];
            const fields = unit.form.filter((field) => field.id !== slot);
            return [
              {
                kind: unit.id,
                title: unit.title,
                params: JSON.parse(JSON.stringify(schemaOf(fields))),
                secrets: JSON.parse(JSON.stringify(secretsSchemaOf(fields))),
              },
            ];
          }),
        }))
      ).filter(({ kinds }) => kinds.length > 0),
    }),
    // `secrets` go straight to the provider: nothing here keeps or logs them.
    async create({ provider, kind, params, secrets = {}, name }, { caller }) {
      const agent = agentOf(caller);
      if (
        agent &&
        Object.values(records.connections).filter((one) => one.madeBy === agent).length >=
          AGENT_CONNECTIONS
      )
        throw new Refused("limit", `An agent can add at most ${AGENT_CONNECTIONS} connections.`);
      const maker = named(unitProviders(), provider, "connection provider");
      const unit = (await kinds(maker)).units.find((one) => one.id === kind);
      const slot = unit && slotFieldOf(unit);
      if (!unit || !slot) throw new Refused("invalid", `${provider} offers no ${kind}.`);
      // A connection made for no agent has no agent to hold what the unit builds.
      if (unit.capability)
        throw new Refused(
          "invalid",
          `${unit.title} builds a ${unit.capability.title}, which an agent holds: add it to an agent.`,
        );
      const declared = Object.keys(secrets).filter((id) =>
        unit.form.some((field) => field.id === id && field.value === "secret"),
      );
      const settled = settle(
        unit.form,
        { ...params, [slot]: PERSON_SLOT } as z.infer<typeof FieldValues>,
        declared,
      );
      if (settled.problems.length)
        throw new Refused("invalid", settled.problems.map((one) => one.message).join(" "));
      const applied = await makeConnection(maker, {
        unit: kind,
        values: settled.values,
        secrets,
        needs: {},
        agent: "person",
        name,
      });
      const [made] = applied.connections;
      if (!made || applied.connections.length !== 1) {
        await removeInstance(maker, { instance: applied.instance }).catch(async () => {
          for (const one of applied.connections)
            await hubEnd.closeActor({ actorId: one.connection });
        });
        throw new Refused("failed", `${kind} didn't make one connection.`);
      }
      const { connection, target } = made;
      try {
        records.connections[connection] = {
          provider,
          kind,
          target,
          madeBy: caller,
          // One an agent made goes with it.
          ...(agent ? { madeFor: agent } : {}),
          at: new Date().toISOString(),
        };
        records.instances[connection] = applied.instance;
        save();
      } catch (error) {
        await hubEnd.closing(connection, () => removeConnection(connection, provider));
        forget(connection);
        throw error;
      }
      return { connection };
    },
    async list() {
      const actors = await hubEnd.openActors();
      return {
        connections: await Promise.all(
          Object.entries(records.connections).flatMap(([connection, origin]) => {
            if (hubEnd.computers?.family(connection)) return [];
            const actor = actors.get(connection);
            return actor
              ? [
                  connectionStatus(connection).then(({ state }) => ({
                    connection,
                    name: actor.name,
                    state,
                    origin,
                  })),
                ]
              : [];
          }),
        ),
      };
    },
    async get({ connection }) {
      hubEnd.computers?.exclude(connection);
      const origin = originOf(connection);
      return {
        connection,
        name: await hubEnd.nameOf(connection),
        origin,
        status: await connectionStatus(connection),
      };
    },
    async remove({ connection }, { caller }) {
      hubEnd.computers?.exclude(connection);
      const origin = originOf(connection);
      if (agentOf(caller) && origin.madeBy !== caller)
        throw new Refused("unknown", `You have no connection ${connection}.`);
      if (unitMaking(connection))
        throw new Refused("state", "This connection came with a unit: remove the unit.");
      await removeConnection(connection, origin.provider);
      forget(connection);
      save();
      return {};
    },
  });

  const skillsAnswering = personOnly<SkillsHandlers>("skills", {
    add: async (input, { caller }) => {
      const agent = agentOf(caller);
      if (agent) {
        // An agent writes a skill of its own: it can't read a folder, or replace one there is.
        if ("path" in input) throw new Refused("forbidden", "An agent gives a skill as files.");
        const named = library.nameOf(input.files);
        if (library.has(named)) throw new Refused("state", `There is a skill ${named} already.`);
        if (
          Object.values(records.authors.skills).filter((one) => one === agent).length >=
          AGENT_SKILLS
        )
          throw new Refused("limit", `An agent can write at most ${AGENT_SKILLS} skills.`);
        const bytes = Object.values(input.files).reduce(
          (sum, text) => sum + Buffer.byteLength(text),
          0,
        );
        if (bytes > AGENT_SKILL_BYTES)
          throw new Refused("limit", "An agent's skill can be at most 1 MB.");
        const added = library.add(input.files, named);
        // An agent's own: no unit's copy any more.
        delete records.copies[added.name];
        records.uncopied = records.uncopied.filter((one) => one !== added.name);
        records.authors.skills[added.name] = agent;
        save();
        return added;
      }
      const added = library.add("path" in input ? readSkillFolder(input.path) : input.files);
      // The person's own: no unit's copy any more, and never brought up to date.
      delete records.copies[added.name];
      records.uncopied = records.uncopied.filter((one) => one !== added.name);
      // Replaced by the person, it's the person's.
      delete records.authors.skills[added.name];
      save();
      await Promise.all(
        Object.entries(records.agents).flatMap(([agent, record]) =>
          record.skills.includes(added.name) ? [changed(agent)] : [],
        ),
      );
      return added;
    },
    list: (_, { caller }) => ({
      skills: library.list().filter((one) => seesSkill(caller, one.name)),
    }),
    get: ({ name }, { caller }) => {
      const entry = seesSkill(caller, name) ? library.entry(name) : undefined;
      if (!entry) throw new Refused("unknown", `Management has no skill ${name}.`);
      return {
        ...entry,
        text: library.read(name) as string,
        files: library.paths(name),
        agents: Object.entries(records.agents)
          .filter(([, record]) => record.skills.includes(name))
          .map(([agent]) => agent),
      };
    },
    remove: async ({ name }, { caller }) => {
      const agent = agentOf(caller);
      if (!library.has(name) || (agent && records.authors.skills[name] !== agent))
        throw new Refused("unknown", `Management has no skill ${name}.`);
      const told = dropSkill(name);
      delete records.authors.skills[name];
      save();
      await told;
      return {};
    },
  });

  return {
    /** Management's interfaces, as the person reaches them: what control's tools call. */
    person,
    /** `agents@1`'s handler of a method, as control's offers call it. */
    asControl,
    /** `agents@1`'s handlers, through the gate. */
    agents: agentsAnswering,
    /** `agents@2`'s handlers. */
    agents2: agents2Answering,
    creation: creationAnswering,
    /** `connections@1`'s handlers, through the gate. */
    connections: connectionsAnswering,
    /** `skills@1`'s handlers, through the gate. */
    skills: skillsAnswering,
  };
}
