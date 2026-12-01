/**
 * Management's answers to the person's page: `agents@1` and `agents@2`, of the management set, with
 * its records and nothing more. It takes nothing of management's other parts: what it calls of them,
 * the hub end's, the agent end's and the capability end's calls and the build's, it is handed.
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
  type HeldCapability,
  skills,
  type Template2,
} from "@agentorg/interfaces";
import { type Export, Refused } from "@agentorg/sdk";
import type { z } from "zod";
import {
  type Activity,
  AGENTS_UNIT,
  type AgentRecord,
  CONTROL_ROOT,
  keysOf,
  type Records,
} from "./records.js";

type Origin = z.infer<typeof ConnectionOrigin>;
type TheAgent = z.infer<typeof AgentRecord>;
type TheRecords = z.infer<typeof Records>;
type Methods = (typeof agents)["methods"];
/** What `agents@1`'s method is given, as checked, and what it answers. */
type In<M extends keyof Methods> = z.output<Methods[M]["input"]>;
type Out<M extends keyof Methods> = z.input<Methods[M]["output"]>;
type AgentHandlers = Parameters<Export<typeof agents>["implement"]>[0];
type Agents2Handlers = Parameters<Export<typeof agents2>["implement"]>[0];
/** The handlers of the two the parent still answers, by name, which the gate wraps. */
type Gated = {
  connections: Parameters<Export<typeof connections>["implement"]>[0];
  skills: Parameters<Export<typeof skills>["implement"]>[0];
};
type Json = z.infer<typeof Arguments>[string];
type Held = z.infer<typeof HeldCapability>;
/** How a mount stands, as its provider says it. */
type Stood = { state: Held["state"]; detail?: string };
/** A provider exposed to management now, as an end lists it: what else it holds is the end's. */
type Listed = { actor: string };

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
  /** The skills: whether there is one, and what one says of itself. */
  library: {
    has(name: string): boolean;
    entry(name: string): Omit<Out<"get">["skills"][number], "instance"> | undefined;
  };
  /** The control log: a line kept, and its lines read. */
  activity: { add(entry: Activity): void; read(input: In<"activity">): Out<"activity"> };
  /** What every one of these answers; one that doesn't is logged and left out. */
  fromEach<T, R>(list: T[], read: (one: T) => Promise<R>): Promise<R[]>;
  /** The hub end's calls it makes. */
  hubEnd: {
    /** An Actor's name on the Hub. */
    nameOf(actor: string): Promise<string>;
    /** The Actors that aren't closed, by id. */
    openActors(): Promise<ReadonlyMap<string, { name: string }>>;
    /** Expose a connection's tools to an agent; it gives the slot. */
    exposeConnection(agent: string, connection: string, as?: string): Promise<string>;
    /** `hub.grants@1`'s `unexpose`, made once, as given. */
    unexpose(input: { to: string; slot: string }): Promise<unknown>;
  };
  /** The agent end's calls it makes. */
  agentEnd: {
    /** The agent providers exposed to management now. */
    agentProviders(): A[];
    /** What one of them offers to create, as it says. */
    creatables: (
      provider: A,
    ) => Promise<{ creatables: Omit<Out<"creatable">["creatables"][number], "provider">[] }>;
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
  };
  /** The capability end's calls it makes. */
  capabilityEnd: {
    /** The unit providers exposed to management now. */
    unitProviders(): U[];
    /** One of them's `live`, made once, as given. */
    live: (
      provider: U,
      input: { instance: string; surface: In<"live">["surface"]; mode: In<"live">["mode"] },
    ) => Promise<Out<"live">>;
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
  stacks: {
    units(): Promise<Out<"units">>;
    templates(): Promise<Out<"templates">>;
    saveTemplate(template: In<"saveTemplate">, agent?: string): Promise<Out<"saveTemplate">>;
    removeTemplate(input: In<"removeTemplate">, agent?: string): Out<"removeTemplate">;
    check(input: In<"check">): Promise<Out<"check">>;
    create(input: In<"create">, caller: string): Promise<Out<"create">>;
    /** One change to an agent at a time. */
    serial<T>(agent: string, work: () => T | Promise<T>): Promise<T>;
    addUnit(input: In<"addUnit">, caller: string): Promise<Out<"addUnit">>;
    removeUnit(input: In<"removeUnit">): Promise<Out<"removeUnit">>;
    /** Have agents reach the agents their control lets them: those `which` says, or all. */
    reachAgents(which?: (reached: string, holder: string) => boolean): Promise<void>;
    /** Settles once each creation under way now has ended, or after `ms`. */
    created(ms: number): Promise<void>;
    /** The agent's stack, as providers made it, and which unit gave each skill and slot. */
    read(
      agent: string,
      record: TheAgent,
    ): Promise<{
      units: Out<"get">["units"];
      tools: { slot: string; provider: string }[];
      instanceOfSkill(name: string): string | undefined;
      instanceOfSlot(slot: string): string | undefined;
      capabilities: Out<"get">["capabilities"];
    }>;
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
 * Management's answers for one Hub connection: `agents@1`'s and `agents@2`'s handlers, each to be
 * implemented as it is, and the gate's two ends, which control and its offers call.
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
    library,
    activity,
    fromEach,
    hubEnd,
    agentEnd,
    capabilityEnd,
    stacks,
    removeWhole,
  } = parts;
  const {
    agentProviders,
    changed,
    status: agentStatus,
    start: startAgent,
    stop: stopAgent,
  } = agentEnd;
  const { unitProviders, offered, connectionStatus } = capabilityEnd;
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
      ? await stacks.controlSchema()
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
  const personOnly = <H>(name: keyof typeof personHandlers, handlers: H): H => {
    const held = handlers as Record<string, Handler>;
    personHandlers[name] = held;
    return Object.fromEntries(
      Object.entries(held).map(([method, handler]) => [
        method,
        async (input: unknown, context: { caller: string }) => {
          if (
            !byControl.has(context) &&
            (records.agents[context.caller] || creating.has(context.caller))
          )
            throw new Refused("forbidden", "An agent reaches this through its control unit.");
          // The person's own change to an agent is kept in the control log, as control's
          // are; control's own calls reach these handlers directly, and are logged there.
          const asked = input as Record<string, unknown>;
          const tool = name === "agents" ? changeOf(method, asked) : undefined;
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

  const agentsAnswering = personOnly<AgentHandlers>("agents", {
    capabilities: async () => ({ capabilities: await withControl(await offered()) }),
    creatable: async () => ({
      creatables: (
        await fromEach(agentProviders(), async (provider) =>
          (
            await agentEnd.creatables(provider)
          ).creatables.map((one) => ({
            ...one,
            provider: provider.actor,
          })),
        )
      ).flat(),
    }),
    providers: async () => ({
      providers: await Promise.all(
        agentProviders().map(async ({ actor }) => ({
          provider: actor,
          name: await hubEnd.nameOf(actor),
        })),
      ),
    }),

    units: () => stacks.units(),
    templates: () => stacks.templates(),
    saveTemplate: (template, { caller }) => stacks.saveTemplate(template, agentOf(caller)),
    removeTemplate: (input, { caller }) => stacks.removeTemplate(input, agentOf(caller)),
    check: (input) => stacks.check(input),
    create: (input, { caller }) => stacks.create(input, caller),
    async addUnit(input, { caller }) {
      const added = await stacks.serial(input.agent, () => stacks.addUnit(input, caller));
      // An agents unit added reaches the agents it may talk to.
      if (input.unit.unit === AGENTS_UNIT)
        await stacks.reachAgents((_, holder) => holder === input.agent);
      return added;
    },
    removeUnit: (input) => stacks.serial(input.agent, () => stacks.removeUnit(input)),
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
      await stacks.created(listWaitMs ?? LIST_WAIT_MS);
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
      const { units, tools, instanceOfSkill, instanceOfSlot, capabilities } = await stacks.read(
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
      stacks.serial(input.agent, async () => {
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
      stacks.serial(input.agent, async () => {
        const record = recordOf(input.agent);
        if (stacks.fromUnit(record, input))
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
      const [base] = (
        (await handlerOf("creatable")({}, { caller })) as {
          creatables: { provider: string; id: string }[];
        }
      ).creatables;
      if (!base) throw new Refused("not_connected", "No agent provider is connected.");
      return stacks.create(
        {
          stack: { base: { provider: base.provider, creatable: base.id }, units: [] },
          name,
          ...(purpose ? { purpose } : {}),
          ...(avatar ? { avatar } : {}),
        } as never,
        caller,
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

  return {
    /** Management's interfaces, as the person reaches them: what control's tools call. */
    person,
    /** `agents@1`'s handler of a method, as control's offers call it. */
    asControl,
    /** `agents@1`'s handlers, through the gate. */
    agents: agentsAnswering,
    /** `agents@2`'s handlers. */
    agents2: agents2Answering,
    /**
     * Temporary: the gate, for `connections@1` and `skills@1` while management's parent still
     * answers them. The next pull request moves them here and removes this.
     */
    gate: <N extends keyof Gated>(name: N, handlers: Gated[N]) => personOnly(name, handlers),
  };
}
