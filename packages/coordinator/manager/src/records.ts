/**
 * Management's records: what it keeps of each agent and of what was made for it, and the shapes and
 * names its parts share. It takes nothing of management's own.
 */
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
import type { Slot } from "@agentorg/sdk";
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

export const AGENTS_UNIT = "control";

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
