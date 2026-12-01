/**
 * Management's records: what it keeps of each agent and of what was made for it, the store that
 * reads and saves them, and the shapes and names its parts share. It takes nothing of management's
 * own.
 */
import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  AgentCapability,
  type agents,
  ConnectionOrigin,
  FactRow,
  FieldValues,
  ResultKind,
  Surface,
  Template,
  Template2,
  type Unit,
  UnitResult,
  type unitProvider,
  View,
} from "@agentorg/interfaces";
import { type Log, Refused, type Slot } from "@agentorg/sdk";
import { z } from "zod";

/** A unit an agent has: what its provider made, and what was filled in. Never a secret. */
export const UnitRecord = z.object({
  /** Management's own id for it. */
  instance: z.string(),
  provider: z.string(),
  /** The provider's id for it. */
  providerInstance: z.string(),
  unit: z.string(),
  title: z.string(),
  values: FieldValues,
  /** By kind, the instance it took each result from. */
  needs: z.record(ResultKind, z.string()),
  results: z.array(UnitResult),
  connections: z.array(z.object({ slot: z.string(), connection: z.string() })),
  skills: z.array(z.string()),
  /** It was added as the MCP unit, and reads back as one. */
  viaMcp: z.literal(true).optional(),
});
/**
 * Something an agent holds, as it was built: what `agents.get` gives of it, and the Actor that
 * is it, which the person is connected to. One made only of plugins has no Actor, and so no slots
 * of the person's.
 */
/**
 * An agent's own capability, the one its creatable gives it, is kept with the agent itself as its
 * `from`: no unit is, and a manager from before own capabilities still reads the record.
 */
/**
 * What an agent holds, kept as written: its surfaces, its views and their rows keep members a
 * later version added, which this version doesn't know, so going back and forth loses none of
 * them. Only what this version knows is answered (`known`).
 */
const CapabilityRecord = z.looseObject(AgentCapability.shape).extend({
  actor: z.string().optional(),
  surfaces: z.array(z.looseObject(Surface.shape)).max(16),
  views: z
    .array(
      z
        .looseObject(View.shape)
        .extend({ fixed: z.array(z.looseObject(FactRow.shape)).max(32).optional() }),
    )
    .max(32),
});
/** Of a kept object, the members `schema` knows. */
const knownTo = <T extends z.ZodObject>(schema: T, kept: object) =>
  Object.fromEntries(
    Object.entries(kept).filter(([key]) => Object.hasOwn(schema.shape, key)),
  ) as z.output<T>;
/** What a kept capability is, as this version answers it. */
export const known = (kept: z.output<typeof CapabilityRecord>) => ({
  ...knownTo(AgentCapability, kept),
  surfaces: kept.surfaces.map((one) => knownTo(Surface, one)),
  views: kept.views.map(({ fixed, ...view }) => ({
    ...knownTo(View, view),
    ...(fixed ? { fixed: fixed.map((row) => knownTo(FactRow, row)) } : {}),
  })),
});
/**
 * A capability mounted on an agent through management: what made it, the provider's id for it,
 * and what it was made with, with no argument its schema marks `secret`. `by` is who mounted it.
 */
export const MountRecord = z.object({
  /** Management's own id for it. */
  mounted: z.string(),
  provider: z.string(),
  /** The provider's id for it; empty while the provider hasn't said. */
  providerMounted: z.string(),
  capability: z.string(),
  title: z.string(),
  arguments: z.record(z.string(), z.json()),
  by: z.string(),
  /** The template's mount it was mounted with, as one of the template's own. */
  parent: z.string().optional(),
  /**
   * What management wired of what the provider made for it: its connections, exposed to the agent
   * at their slots, and the skills it exposed to the agent for it. Its capability, if it made one, is
   * the agent's capability `from` this mount.
   */
  made: z
    .object({
      connections: z.array(z.object({ slot: z.string(), connection: z.string() })),
      skills: z.array(z.string()),
    })
    .optional(),
});
/** What only management knows of an agent: where it came from, what it is told, and its skills. */
export const AgentRecord = z.object({
  provider: z.string(),
  creatable: z.string(),
  instructions: z.string(),
  skills: z.array(z.string()),
  purpose: z.string().optional(),
  avatar: z.string().optional(),
  template: z.string().optional(),
  units: z.array(UnitRecord).default([]),
  /** What it holds, in its stack's order: one for each applied unit that builds one. */
  capabilities: z.array(CapabilityRecord).default([]),
  /** What was mounted on it through management, in the order it was. */
  mounted: z.array(MountRecord).default([]),
  /** Its export that is its chats, as its provider named it; `chat` for one kept before this was. */
  chat: z.string().default("chat"),
  /** The agent that made it, which may be gone by now. */
  parent: z.object({ agent: z.string(), name: z.string() }).optional(),
  /** The parent's computer, when it shares one: its own reach, for agents it makes. */
  computer: z
    .object({
      access: z.string(),
      /** As an earlier version kept it: `local` is on this machine. */
      service: z.string().optional(),
      /** On this machine: this computer, or a container here. */
      here: z.literal(true).optional(),
      browser: z.boolean(),
      connections: z.array(z.object({ slot: z.string(), connection: z.string() })),
      skills: z.array(z.string()),
    })
    .optional(),
});
export const Records = z.object({
  agents: z.record(z.string(), AgentRecord),
  connections: z.record(z.string(), ConnectionOrigin),
  templates: z.record(z.string(), Template).default({}),
  /** The templates of capabilities saved, by id: one under a shipped one's id is listed in its place. */
  capabilityTemplates: z.record(z.string(), Template2).default({}),
  /** A connection the person made, to its provider's id for it; none means they are the same. */
  instances: z.record(z.string(), z.string()).default({}),
  /**
   * Each skill a unit gave, as it was copied here: its unit's provider and unit, and the sha256 of
   * each of its files. It is replaced when its provider serves other text and it is as copied.
   */
  copies: z
    .record(
      z.string(),
      z.object({
        provider: z.string(),
        unit: z.string(),
        files: z.record(z.string(), z.string()),
      }),
    )
    .default({}),
  /**
   * The skills units gave in a home from before copies were kept, still to be taken as copies:
   * each is, once every file is its provider's text or one it shipped.
   */
  uncopied: z.array(z.string()).default([]),
  /** The agent that added a skill or saved a template, which only it may replace or remove. */
  authors: z
    .object({
      skills: z.record(z.string(), z.string()).default({}),
      templates: z.record(z.string(), z.string()).default({}),
    })
    .default({ skills: {}, templates: {} }),
});

type TheUnit = z.infer<typeof Unit>;
type Units = Slot<typeof unitProvider>["call"];
export type AgentCalls = Slot<typeof agents>["call"];
export type CreateInput = Parameters<AgentCalls["create"]>[0];
export type StackInput = Extract<CreateInput, { stack: unknown }>["stack"];

export interface Offer {
  unit: TheUnit;
  provider: string;
  providerName: string;
  /** None for management's own. */
  call?: Units;
}
/** A capability on offer, as the agent is told it. */
export type Offered = { id: string; title: string; description: string };

/** The longest message management gives back, as a problem's or a refusal's. */
export const MAX_MESSAGE = 2000;
/** The unit on offer from the provider of that name on the Hub; refused `unknown` if none is. */
export const offerNamed = (offers: Offer[], providerName: string, unit: string) => {
  const offer = offers.find((one) => one.providerName === providerName && one.unit.id === unit);
  if (!offer) throw new Refused("unknown", `${providerName} offers no unit ${unit}.`);
  return offer;
};

export const AGENTS_UNIT = "control";
export const AGENTS_SLOT = "control";
/** Management's own units. They ask no provider: each is an exposure, and is read back as one, no unit. */
export const SKILL_UNIT = "skill";
export const CONNECTION_UNIT = "connection";
/** Its own Memory unit, which is no exposure: a unit of the stack, as the agents unit is. */
export const MEMORY_UNIT = "memory";
/** One exposure, however it's reached: it stands for the Connection unit or a kind of connection. */
export const MCP_UNIT = "mcp";
export const MCP_SLOT = "slot";
export const MCP_HOW = "how";
/**
 * Where a release before exposed management's `agents@1` to an agent holding control, beside its
 * `control` tools. None is now: management takes it off as it starts.
 */
export const AGENTS_REACH = "agents";
/** Management's `agents@1` export. */
export const AGENTS_EXPORT = "agents";
/** The root an AgentOrg control unit gives its agent, or that is mounted on it as `control`. */
export const CONTROL_ROOT = "control";
/** The root that tells an agent holding control what it can mount: management's own. */
export const OFFERED_ROOT = "offered";
/** The roots that are management's own: no caller mounts or unmounts them. */
export const OWN_ROOTS = ["instructions", "skills", OFFERED_ROOT];

/**
 * Where management's `skillTools` is exposed to each agent, so its model is offered the one tool as
 * `settings__skill`, the name it was offered when the agent read skills through its settings.
 */
export const SKILLS_SLOT = "settings";
/** Management's `tools@1` whose one tool reads a skill's files. */
export const SKILL_TOOLS_EXPORT = "skillTools";

type TheAgent = z.infer<typeof AgentRecord>;
/** Whether its AgentOrg control unit gives the agent its control. */
export const unitControls = (record: TheAgent, self: string) =>
  record.units.some((unit) => unit.provider === self && unit.unit === AGENTS_UNIT);
/** Whether the agent holds control: from its unit, or mounted on it. */
export const holdsControl = (record: TheAgent, self: string) =>
  unitControls(record, self) || record.mounted.some((one) => one.capability === CONTROL_ROOT);

/**
 * Each capability a template lists by its key: its capability's id, with `-2`, `-3` and on for a
 * repeat.
 */
export const keysOf = (template: { capabilities: { capability: string }[] }) => {
  const seen = new Map<string, number>();
  return template.capabilities.map(({ capability }) => {
    const count = (seen.get(capability) ?? 0) + 1;
    seen.set(capability, count);
    return count === 1 ? capability : `${capability}-${count}`;
  });
};

/**
 * One line of the control log: a control call or a change of the person's that changed something,
 * or was refused. Never a message or a secret.
 */
export interface Activity {
  caller: string;
  tool: string;
  target?: string;
  outcome: "done" | "refused";
  reason?: string;
}

const FILE = "manager.json";

/**
 * The records as this version reads them. What an agent holds keeps the members a later version
 * added (`CapabilityRecord`). A member this version doesn't know anywhere else, such as in a saved
 * template, whose members say how an agent is built, is left out, and is gone after this version
 * next saves; the rest is still read, where before all of it was set aside. What was left out is
 * given back, to be said once. This relies on zod reporting `unrecognized_keys` at the object's
 * path, which it does for the records' strict shapes: they hold no union of objects, where it
 * could read a record as another of its kinds.
 */
function withoutLater(parsed: unknown) {
  const left: string[] = [];
  for (;;) {
    const read = Records.safeParse(parsed);
    if (read.success) return { read: read.data, left };
    const { issues } = read.error;
    if (!issues.every((issue) => issue.code === "unrecognized_keys")) throw read.error;
    let dropped = false;
    for (const issue of issues) {
      const at = issue.path.reduce<unknown>(
        (value, key) => (value as Record<PropertyKey, unknown> | undefined)?.[key],
        parsed,
      ) as Record<string, unknown> | undefined;
      for (const key of issue.keys)
        if (at && key in at) {
          delete at[key];
          left.push([...issue.path, key].join("."));
          dropped = true;
        }
    }
    if (!dropped) throw read.error;
  }
}

/**
 * Management's records as its folder keeps them, read once, when this is called: `save` writes
 * them whole. With them, the agents being made, and what looks either up.
 */
export function createRecords(dir: string, log: Log) {
  const path = join(dir, FILE);
  const read = (): z.infer<typeof Records> => {
    const empty = {
      agents: {},
      connections: {},
      templates: {},
      capabilityTemplates: {},
      instances: {},
      copies: {},
      uncopied: [],
      authors: { skills: {}, templates: {} },
    };
    let raw: string;
    try {
      raw = readFileSync(path, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return empty;
      throw error;
    }
    try {
      const parsed = JSON.parse(raw);
      const { read, left } = withoutLater(parsed);
      if (left.length > 0)
        log.warn("Management's records hold what a later version wrote: left out.", { left });
      // From before copies were kept: its units' skills are still to be taken as copies, each
      // when its text is one its provider shipped.
      if (parsed && typeof parsed === "object" && !("copies" in parsed))
        read.uncopied = [
          ...new Set(
            Object.values(read.agents).flatMap((agent) =>
              agent.units.flatMap((unit) => unit.skills),
            ),
          ),
        ];
      return read;
    } catch {
      renameSync(path, `${path}.unreadable-${Date.now()}`);
      log.error("Management's records can't be read: they are set aside and start empty.");
      return empty;
    }
  };
  const records = read();
  const save = () => {
    writeFileSync(`${path}.tmp`, JSON.stringify(records), { mode: 0o600, flush: true });
    renameSync(`${path}.tmp`, path);
  };
  /**
   * Agents being made: their provider is given what is mounted on them and they can read their
   * skills, and nothing else can see them yet.
   */
  const creating = new Map<string, z.infer<typeof AgentRecord>>();
  const recordOf = (agent: string) => {
    const record = records.agents[agent];
    if (!record) throw new Refused("unknown", `Management has no agent ${agent}.`);
    return record;
  };
  /** The caller when it's an agent, which reaches these only through its control unit. */
  const agentOf = (caller: string) =>
    records.agents[caller] || creating.has(caller) ? caller : undefined;
  /** A skill an agent added is seen by it and the agents below it, until the person shares it. */
  const seesSkill = (caller: string, name: string) => {
    const author = records.authors.skills[name];
    if (!author || !agentOf(caller)) return true;
    const seen = new Set<string>();
    for (let at: string | undefined = caller; at && !seen.has(at); ) {
      if (at === author) return true;
      seen.add(at);
      at = records.agents[at]?.parent?.agent;
    }
    return false;
  };
  const settingsOf = (agent: string) => creating.get(agent) ?? recordOf(agent);
  const originOf = (connection: string) => {
    const origin = records.connections[connection];
    if (!origin) throw new Refused("unknown", `Management has no connection ${connection}.`);
    return origin;
  };
  const instanceOf = (connection: string) => records.instances[connection] ?? connection;
  const forget = (connection: string) => {
    delete records.connections[connection];
    delete records.instances[connection];
  };
  /** Which unit made a connection, if one did. */
  const unitMaking = (connection: string) => {
    for (const record of Object.values(records.agents))
      for (const unit of record.units)
        if (unit.connections.some((one) => one.connection === connection)) return unit;
    return undefined;
  };
  return {
    records,
    save,
    creating,
    recordOf,
    agentOf,
    seesSkill,
    settingsOf,
    originOf,
    instanceOf,
    forget,
    unitMaking,
  };
}
