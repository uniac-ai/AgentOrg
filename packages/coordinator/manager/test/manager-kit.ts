// What manager's tests share: a real Hub with management on it, stand-in providers that fail on
// cue and record what they were given, and the callers the tests reach management with.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type test from "node:test";
import { Hub, listen, PERSON } from "@agentorg/hub";
import {
  agentControl,
  agents,
  agents2,
  capability,
  capabilityProvider,
  chat,
  connections,
  hubActors,
  hubBindings,
  hubGrants,
  ROOTS_MAX,
  SettingsRoot,
  SKILL_FILE_MAX,
  SkillName,
  SkillPath,
  skills,
  tools,
  unitProvider,
} from "@agentorg/interfaces";
import { defineInterface, event, type Interface, method, Refused, type Slot } from "@agentorg/sdk";
import { connect } from "@agentorg/sdk/client";
import { z } from "zod";
import { startManager } from "../src/index.ts";

export const until = async (condition: () => boolean | Promise<boolean>, ms = 15_000) => {
  for (let waited = 0; !(await condition()); waited += 10) {
    if (waited > ms) throw new Error("timed out waiting");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
};
export const refused = (code: string) => (error: unknown) =>
  error instanceof Refused && error.code === code;
export type Root = z.infer<typeof SettingsRoot>;
export const SKILL = (name: string, text = "Use it well.") =>
  `---\nname: ${name}\ndescription: The ${name} skill.\n---\n${text}\n`;
/**
 * `agent.settings@2` as a release before defined it: what its agents declared at their `settings`
 * slot, bound to management's export of the same name. The contract is gone from this release.
 */
export const agentSettings2 = defineInterface({
  name: "agent.settings",
  major: 2,
  kind: "rpc",
  methods: {
    get: method({
      input: z.object({}),
      output: z.object({ mounted: z.array(SettingsRoot).max(ROOTS_MAX) }),
    }),
    skill: method({
      input: z.object({ name: SkillName, path: SkillPath.optional() }),
      output: z.object({ text: z.string().max(SKILL_FILE_MAX) }),
    }),
  },
  events: { changed: event(z.object({})) },
});
/**
 * What is mounted on an agent, as its provider was last given it: its tree, and of it what
 * management tells it and the rest it holds.
 */
export const settingsRead = async (channel: {
  slots: { settings: { call: { get(input: object): Promise<{ mounted: Root[] }> } } };
}) => {
  const { mounted } = await channel.slots.settings.call.get({});
  const own = (name: string) => mounted.find((root) => root.mounted === name)?.arguments ?? {};
  return {
    mounted,
    instructions: own("instructions").text as string,
    skills: own("skills").skills as { name: string; description: string; always?: string }[],
    /** Its roots but management's own. */
    held: mounted.filter((root) => root.provider !== undefined),
  };
};

export const MODELS = [
  { id: "small", name: "Small" },
  { id: "large", name: "Large" },
];
/** What an agent of the `working` creatable holds of itself, served by the agent. */
export const WORK = {
  id: "work",
  title: "Activity",
  views: [{ id: "activity", place: "column", kind: "activity", operation: "work", slot: "work" }],
};
const CREATABLES = [
  { id: "plain", title: "Plain", description: "No needs.", instructions: "Be plain.", asks: [] },
  {
    id: "asking",
    title: "Asking",
    description: "Asks one thing.",
    instructions: "Be asked.",
    asks: [{ id: "folder", title: "Folder" }],
  },
  {
    id: "working",
    title: "Working",
    description: "Holds its own work.",
    instructions: "Work.",
    asks: [],
    capability: WORK,
  },
];

const NONE = { slots: [], skills: [] };
/** The stand-in provider's units: one with a form, one giving a result, one needing it. */
export const UNITS = [
  {
    id: "files",
    title: "Files",
    description: "A folder.",
    form: [
      {
        id: "folder",
        authority: "setting",
        type: "directory",
        value: "string",
        title: "Folder",
        required: true,
      },
      { id: "token", type: "secret", value: "secret", title: "Token" },
      {
        id: "extra",
        authority: "setting",
        type: "toggle",
        value: "boolean",
        title: "Extra",
        adds: { slots: [{ name: "extra" }], skills: [] },
      },
    ],
    needs: [],
    gives: {
      slots: [{ name: "files" }],
      skills: [{ name: "notes", files: ["SKILL.md", "more/guide.md"] }],
      results: [],
    },
  },
  {
    id: "stand-in",
    title: "Stand-in",
    description: "Makes one connection, and is a kind of connection for that.",
    form: [
      { id: "url", type: "text", value: "string", title: "Address" },
      { id: "token", type: "secret", value: "secret", title: "Token" },
      { id: "slot", type: "text", value: "string", title: "Name", required: true },
    ],
    needs: [],
    gives: { slots: [{ field: "slot" }], skills: [], results: [] },
  },
  {
    id: "machine",
    title: "Machine",
    description: "Somewhere to work.",
    form: [],
    needs: [],
    gives: { ...NONE, results: ["computer"] },
  },
  {
    id: "desk",
    title: "Desk",
    description: "A desk the agent holds, with a side for the person.",
    capability: { id: "desk", title: "Desk" },
    once: true,
    form: [
      {
        id: "lamp",
        type: "toggle",
        value: "boolean",
        title: "Lamp",
        authority: "setting",
        adds: {
          slots: [],
          skills: [],
          surfaces: [{ surface: "lamp", protocol: "stand-in@1" }],
          views: [{ id: "glow", place: "column", kind: "meters", surface: "lamp" }],
        },
      },
    ],
    needs: [],
    gives: {
      slots: [{ name: "desk" }],
      skills: [],
      results: [],
      surfaces: [{ surface: "top", protocol: "stand-in@1" }],
      views: [
        { id: "where", place: "column", kind: "facts" },
        {
          id: "about",
          place: "column",
          kind: "facts",
          operation: "about",
          slot: "desk",
          rows: ["Wood"],
        },
        {
          id: "status",
          place: "frame",
          kind: "status",
          when: "reachable",
          operation: "status",
          slot: "desk",
        },
      ],
    },
  },
  {
    id: "askew",
    title: "Askew",
    description: "A unit whose views show what it doesn't give.",
    capability: { id: "askew", title: "Askew" },
    form: [],
    needs: [],
    gives: {
      slots: [{ name: "askew" }],
      skills: [],
      results: [],
      surfaces: [{ surface: "top", protocol: "stand-in@1" }],
      views: [
        { id: "glow", place: "column", kind: "meters", surface: "lamp" },
        { id: "about", place: "column", kind: "facts", operation: "about", slot: "elsewhere" },
      ],
    },
  },
  {
    id: "badge",
    title: "Badge",
    description: "Gives nothing, so only `once` keeps a second out.",
    once: true,
    form: [],
    needs: [],
    gives: { slots: [], skills: [], results: [] },
  },
  {
    id: "terminal",
    title: "Terminal",
    description: "A terminal on the computer.",
    form: [],
    needs: ["computer"],
    gives: { slots: [{ name: "terminal" }], skills: [], results: [] },
  },
  {
    id: "computer",
    title: "Computer",
    description: "A computer to share.",
    form: [
      // As the real unit asks where a provider that makes is there: a new one among its answers.
      {
        id: "kind",
        type: "choice",
        value: "string",
        title: "Which computer",
        options: [
          { value: "this", title: "This computer" },
          { value: "new", title: "A new computer" },
        ],
      },
      {
        id: "made",
        type: "choice",
        value: "string",
        title: "Made as",
        options: [
          { value: "container", title: "A container on this machine" },
          { value: "remote", title: "At another address" },
        ],
      },
      {
        id: "access",
        authority: "setting",
        type: "choice",
        value: "string",
        title: "Access",
        required: true,
        options: ["none", "read", "files", "terminal"].map((value) => ({ value, title: value })),
      },
      {
        id: "browser",
        authority: "setting",
        type: "toggle",
        value: "boolean",
        title: "Browser",
        adds: { slots: [{ name: "browser" }], skills: [] },
      },
      // This computer's own: the person's screen, and their browser, signed in.
      {
        id: "screen",
        authority: "setting",
        type: "choice",
        value: "string",
        title: "Screen",
        visible: { field: "kind", in: ["this"] },
        options: [
          { value: "on", title: "Your screen", adds: { slots: [{ name: "screen" }], skills: [] } },
          { value: "off", title: "No screen" },
        ],
      },
      {
        id: "ownBrowser",
        authority: "setting",
        type: "choice",
        value: "string",
        title: "Browser",
        visible: { field: "kind", in: ["this"] },
        options: [
          {
            value: "yours",
            title: "Your browser",
            adds: { slots: [{ name: "browser" }], skills: [] },
          },
          { value: "none", title: "No browser" },
        ],
      },
    ],
    needs: [],
    gives: {
      slots: [{ name: "computer" }],
      skills: [{ name: "using-it", files: ["SKILL.md"] }],
      results: [],
    },
  },
  {
    id: "url",
    title: "A server at an address",
    description: "A kind, as the built-in provider has.",
    form: [
      { id: "url", authority: "contacts", type: "text", value: "string", title: "Address" },
      { id: "public", type: "toggle", value: "boolean", title: "Public addresses only" },
      { id: "slot", type: "text", value: "string", title: "Name", required: true },
    ],
    needs: [],
    gives: { slots: [{ field: "slot" }], skills: [], results: [] },
  },
  {
    id: "runner",
    title: "Runner",
    description: "Runs a program.",
    form: [{ id: "program", authority: "runs", type: "text", value: "string", title: "Program" }],
    needs: [],
    gives: { slots: [], skills: [], results: [] },
  },
  {
    id: "closed",
    title: "Closed",
    description: "Declares nothing, so an agent may set nothing of it.",
    form: [{ id: "mode", type: "text", value: "string", title: "Mode" }],
    needs: [],
    gives: { slots: [], skills: [], results: [] },
  },
  {
    id: "vault",
    title: "Vault",
    description: "Needs a secret no agent can give.",
    form: [{ id: "key", type: "secret", value: "secret", title: "Key", required: true }],
    needs: [],
    gives: { slots: [{ name: "vault" }], skills: [], results: [] },
  },
  {
    id: "paused",
    title: "Paused",
    description: "Its one way can't be had now.",
    form: [
      {
        id: "where",
        type: "choice",
        value: "string",
        title: "Where",
        options: [{ value: "here", title: "Here", unavailable: "Here is down for now." }],
      },
    ],
    needs: [],
    gives: { slots: [], skills: [], results: [] },
  },
] as const;

/** A real Hub, management on it, one who calls it, and stand-in providers that can fail on cue. */
/** What the stand-in agent provider makes for its agents, as the executor makes memory. */
export const MEMORY = {
  id: "memory",
  title: "Memory",
  description: "It remembers what you tell it to.",
  arguments: { type: "object" as const, properties: {}, additionalProperties: false },
};
export const GITHUB = {
  id: "github",
  title: "GitHub",
  description: "Its repositories, as functions.",
  arguments: {
    type: "object" as const,
    properties: {
      owner: { type: "string", title: "Owner" },
      token: { type: "string", title: "Token", secret: true },
    },
    required: ["owner", "token"],
  },
};
/** Control, as an agent's executor offers it. */
export const CONTROL = {
  id: "control",
  title: "Control",
  description: "It mounts and unmounts capabilities.",
  arguments: { type: "object" as const, properties: {} },
};
/** Memory as an agent says it holds it, and what memory mounted inside the agent. */
const MEMORY_HELD = { name: "memory", title: "Memory", state: "mounted" as const };
export const TIDY_HELD = {
  name: "memory-tidy",
  title: "Memory keeps itself",
  state: "mounted" as const,
  parent: "memory",
};

export async function setup(
  t: test.TestContext,
  extra: Partial<Parameters<typeof startManager>[0]> = {},
) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "agentorg-manager-")));
  const home = join(root, "home");
  const dir = join(root, "manager");
  const hub = Hub.open(home);
  const server = await listen(hub);
  const leaving: (() => void | Promise<void>)[] = [];
  t.after(async () => {
    for (const leave of leaving.reverse()) await leave();
    await server.close();
    hub.close();
    rmSync(root, { recursive: true, force: true });
  });
  const person = await connect({
    hubUrl: server.url,
    actorId: PERSON,
    credential: readFileSync(join(home, "person-credential"), "utf8").trim(),
    slots: { actors: hubActors, grants: hubGrants, bindings: hubBindings },
    declare: false,
  });
  leaving.push(() => person.close());

  const management = hub.state.createActor(PERSON, {
    name: "Management",
    bindings: ["actors", "grants", "bindings"].map((slot) => ({
      slot,
      provider: "hub",
      export: slot,
    })),
  });
  /** What management logged as information, and as warnings. */
  const logged: string[] = [];
  const warned: { line: string; fields?: unknown }[] = [];
  const startManagement = () =>
    startManager({
      hubUrl: server.url,
      actorId: management.actorId,
      credential: management.credential as string,
      dir,
      log: {
        info: (line) => logged.push(line),
        warn: (line, fields) => warned.push({ line, fields }),
        error: () => {},
      },
      ...extra,
    });
  let manager = await startManagement();
  leaving.push(() => manager.close());

  /** What the stand-ins should do wrong, and what they were given. */
  const script: {
    fail?: string;
    alsoFail?: string;
    /**
     * Its agents declare a `settings` slot of their own, as a release before's did, where
     * management exposes its skill tools.
     */
    declaresSettings?: boolean;
    chat?: string;
    /** Parties whose conversation's turn failed. */
    failed?: string[];
    /** Its agents refuse a message, as a stopped one does. */
    busy?: boolean;
    /** Whether an agent says it is working. */
    working?: boolean;
    noTools?: boolean;
    skillName?: string;
    /** The text of the skills it serves, and the sha256 of earlier texts it says it shipped. */
    skillText?: string;
    shipped?: string[];
    /** The slot a unit says it made, instead of the one it declared. */
    wrongSlot?: string;
    /** A unit that gives no result, though it said it would. */
    noResults?: boolean;
    /** Problems the unit's own check finds. */
    problems?: { field?: string; message: string }[];
    /** Run while a unit is being applied, in the middle of a creation. */
    during?: () => Promise<void>;
    /** A unit that builds no capability, though it said it would. */
    noCapability?: boolean;
    /** A unit whose capability is made only of plugins, with no Actor. */
    noActor?: boolean;
    /** A unit whose capability has plugins beside its Actor. */
    withPlugins?: boolean;
    /** The fixed rows a unit gives, by view, instead of those it declared. */
    rows?: Record<string, { label: string; value: string }[]>;
    /** What each instance's status says it is in today's words. */
    now?: { values: Record<string, unknown>; rows?: Record<string, object[]> };
    /**
     * The Computer unit states this computer, as where no provider that makes is there: no
     * `kind`, and its screen and the person's browser never shown.
     */
    stated?: boolean;
    /**
     * The whole form's container answer: none, as on a Mac with the AgentOrg app, which makes
     * none, or greyed, as where the provider can't make one now.
     */
    container?: "none" | "greyed";
    /** Problems the capability provider finds with the arguments of a mount. */
    mountProblems?: { path?: string; message: string }[];
    /** The one capability whose mount has those problems; with none, every one's. */
    problemsOf?: string;
  } = {};
  const given: {
    secrets: unknown[];
    removed: string[];
    applied: { unit: string; values: object; secrets: object; needs: object; agent: string }[];
    checked: { unit: string; values: object; secrets: string[] }[];
    /** What the capability provider was asked to mount, and to take off. */
    mounted: { agent: string; capability: string; arguments: object }[];
    unmounted: { agent: string; mounted: string }[];
    /** Each list of what is mounted on an agent the agent provider was given, in order. */
    lists: { agent: string; mounted: unknown[] }[];
    /** For each list given, what was exposed to its agent as it came: each slot and export. */
    exposedAtList: { agent: string; exposed: string[] }[];
  } = {
    secrets: [],
    removed: [],
    applied: [],
    checked: [],
    mounted: [],
    unmounted: [],
    lists: [],
    exposedAtList: [],
  };
  /** What the capability provider holds on each agent, by its id for each. */
  const mountedOn = new Map<string, Map<string, string>>();
  const failing = (step: string) => {
    if (script.fail === step || script.alsoFail === step)
      throw new Refused("failed", `${step} failed on cue.`);
  };
  const running = new Map<string, { close(): void; slots: never; on?: never }>();
  const credentials = new Map<string, string>();
  /** Every message sent to each agent, in the order they came, whoever sent it. */
  const chats = new Map<string, { text: string; with: string }[]>();
  /** Each agent's own side, to reach what is exposed to it as it would. */
  const contexts = new Map<
    string,
    { exposed(): { slot: string; provider: { actor: string }; call: unknown }[] }
  >();

  // A stand-in agent provider: each agent is an Actor on its own channel, as the bundled one's are.
  const agentActor = hub.state.createActor(PERSON, {
    name: "Agents",
    bindings: [{ slot: "actors", provider: "hub", export: "actors" }],
  });
  const stopped = new Set<string>();
  const chosen = new Map<string, string>();
  const agentsProvider = await connect({
    hubUrl: server.url,
    actorId: agentActor.actorId,
    credential: agentActor.credential as string,
    slots: { actors: hubActors },
    // It makes capabilities for its agents too, as the bundled one does.
    exports: { provider: agentControl, capabilities: capabilityProvider },
    start(ctx) {
      ctx.exports.capabilities.implement({
        capabilities: () => ({ capabilities: [MEMORY, GITHUB, CONTROL] }),
        skill: () => {
          throw new Refused("unknown", "It makes no skills.");
        },
        status: () => {
          throw new Refused("unimplemented", "It doesn't say how a mount stands.");
        },
        mount(input) {
          given.mounted.push(input);
          if (
            script.mountProblems &&
            (!script.problemsOf || script.problemsOf === input.capability)
          )
            return { problems: script.mountProblems };
          if (script.fail === "mount")
            throw new Refused(
              "failed",
              `GitHub refused the token ${String(input.arguments.token)}.`,
            );
          const held = mountedOn.get(input.agent) ?? new Map<string, string>();
          if ([...held.values()].includes(input.capability))
            throw new Refused("state", "It holds that already.");
          const id = `held-${input.capability}-${held.size + 1}`;
          held.set(id, input.capability);
          mountedOn.set(input.agent, held);
          return { mounted: id };
        },
        unmount(input) {
          given.unmounted.push(input);
          failing("unmount");
          if (!mountedOn.get(input.agent)?.delete(input.mounted))
            throw new Refused("unknown", "Not held.");
          return {};
        },
      });
      ctx.exports.provider.implement({
        creatable: () => ({
          creatables: CREATABLES.map((one) => ({
            ...one,
            choice: { executor: agentActor.actorId, revision: one.id },
          })),
        }),
        confirm: () => ({}),
        async allocate({ name }) {
          failing("agent");
          const { actorId, credential } = await ctx.slots.actors.call.create({ name });
          credentials.set(actorId, credential as string);
          const client = await connect({
            hubUrl: server.url,
            actorId,
            credential: credential as string,
            slots: script.declaresSettings ? { settings: agentSettings2 } : {},
            // What a `working` agent holds of itself it serves as these.
            exports: { chat, capability, tools },
            start(own) {
              contexts.set(actorId, own as never);
              const said: { id: string; role: "user"; text: string; at: string; with: string }[] =
                [];
              chats.set(actorId, said);
              const failed = (party: string) => (script.failed ?? []).includes(party);
              own.exports.chat.implement({
                // A message is in the caller's conversation, as the engine keeps it.
                send(input, { caller }) {
                  const text = "text" in input ? (input.text ?? "") : "";
                  if (script.busy) throw new Refused("busy", "It is stopped.");
                  const id = `m-${said.length + 1}`;
                  said.push({ id, role: "user", text, at: new Date().toISOString(), with: caller });
                  return { messageId: id };
                },
                history({ with: party }, { caller }) {
                  const of = party ?? caller;
                  return {
                    messages: said
                      .filter((one) => one.with === of)
                      .map(({ with: _, ...message }) => message),
                    more: false,
                  };
                },
                // The agent is working when a test says so.
                state: () => ({ state: script.working ? ("working" as const) : ("idle" as const) }),
                list(_, { caller }) {
                  const parties = [...new Set(said.map((one) => one.with))]
                    .filter((party) => caller === "person" || party === caller)
                    .reverse();
                  return {
                    conversations: parties.map((party) => {
                      const theirs = said.filter((one) => one.with === party);
                      const last = theirs.at(-1) as (typeof said)[number];
                      return {
                        with: party,
                        at: theirs[0]?.at ?? last.at,
                        latest: {
                          id: last.id,
                          at: last.at,
                          role: "user" as const,
                          text: last.text.slice(0, 200),
                        },
                        // A party a test names as failed has that problem.
                        ...(failed(party)
                          ? { problem: { code: "usage_limit", message: "Usage limit reached." } }
                          : {}),
                      };
                    }),
                    more: false,
                  };
                },
              });
              // Its Work, as the Assistant serves it: one operation.
              own.exports.tools.implement({
                list: () => ({ tools: [{ name: "work", inputSchema: { type: "object" } }] }),
                call: () => ({ output: `The work of ${name}.` }),
                stop: () => ({}),
              });
            },
          });
          running.set(actorId, client as never);
          leaving.push(() => client.close());
          return { agent: actorId, chat: script.chat ?? "chat", assignment: actorId };
        },
        mounted(input) {
          failing("mounted");
          given.lists.push(input);
          given.exposedAtList.push({
            agent: input.agent,
            exposed: hub.state
              .bindings(input.agent)
              .filter((one) => one.consumer === input.agent && one.exposed)
              .map((one) => `${one.slot} ${one.export}`)
              .sort(),
          });
          return {};
        },
        status: ({ agent }) => {
          failing("agent.status");
          // What it holds, as the agent says it: memory keeps itself, a child of its own.
          const held = [...(mountedOn.get(agent)?.values() ?? [])].flatMap((name) =>
            name === "memory"
              ? [{ ...MEMORY_HELD }, { ...TIDY_HELD }]
              : [{ name, title: name, state: "mounted" as const }],
          );
          return {
            state: stopped.has(agent) ? ("stopped" as const) : ("running" as const),
            ...(held.length > 0 ? { mounted: held } : {}),
          };
        },
        start: ({ agent }) => {
          stopped.delete(agent);
          return {};
        },
        stop: ({ agent }) => {
          stopped.add(agent);
          return {};
        },
        // The models it offers, and the one chosen for the agent.
        models: ({ agent }) => ({
          models: MODELS,
          ...(chosen.has(agent) ? { current: chosen.get(agent) as string } : {}),
        }),
        setModel({ agent, model }) {
          if (model && !MODELS.some((one) => one.id === model))
            throw new Refused("unknown", `${model} isn't one of the models offered.`);
          if (model) chosen.set(agent, model);
          else chosen.delete(agent);
          return {};
        },
        async retire({ agent }) {
          failing("agent.remove");
          given.removed.push(agent);
          running.get(agent)?.close();
          running.delete(agent);
          await ctx.slots.actors.call.close({ actorId: agent });
          return {};
        },
      });
    },
  });
  leaving.push(() => agentsProvider.close());

  // A stand-in unit provider: an instance holds the connections it made, each an Actor.
  const unitsActor = hub.state.createActor(PERSON, {
    name: "Units",
    bindings: [{ slot: "actors", provider: "hub", export: "actors" }],
  });
  const unitsClient = await connect({
    hubUrl: server.url,
    actorId: unitsActor.actorId,
    credential: unitsActor.credential as string,
    slots: { actors: hubActors },
    exports: { provider: unitProvider },
    start(ctx) {
      const held = new Map<
        string,
        { slot: string; connection: string; client: { close(): void } }[]
      >();
      ctx.exports.provider.implement({
        units: () => ({
          units: UNITS.map((unit) =>
            script.stated
              ? statedComputer(unit)
              : script.container
                ? withContainer(unit, script.container)
                : unit,
          ) as never,
        }),
        skill: ({ path, name }) => {
          failing("skill");
          return {
            text:
              path === "SKILL.md" ? SKILL(script.skillName ?? name, script.skillText) : "A guide.",
            ...(script.shipped ? { shipped: script.shipped } : {}),
          };
        },
        check: (input) => {
          given.checked.push(input);
          return { problems: script.problems ?? [] };
        },
        async apply({ unit, values, secrets, needs, agent, name }) {
          await script.during?.();
          failing("apply");
          given.applied.push({ unit, values, secrets, needs, agent });
          given.secrets.push(secrets);
          const slots =
            unit === "files"
              ? ["files", ...(values.extra ? ["extra"] : [])]
              : unit === "terminal"
                ? ["terminal"]
                : unit === "stand-in" || unit === "url"
                  ? [values.slot as string]
                  : unit === "computer"
                    ? [
                        "computer",
                        ...(values.browser || values.ownBrowser === "yours" ? ["browser"] : []),
                        ...(values.screen === "on" ? ["screen"] : []),
                      ]
                    : unit === "vault"
                      ? ["vault"]
                      : unit === "desk"
                        ? ["desk"]
                        : [];
          const made = [];
          for (const slot of slots) {
            const { actorId, credential } = await ctx.slots.actors.call.create({ name });
            const client = await connect({
              hubUrl: server.url,
              actorId,
              credential: credential as string,
              exports: script.noTools ? {} : { tools },
            });
            leaving.push(() => client.close());
            made.push({ slot: script.wrongSlot ?? slot, connection: actorId, client });
          }
          // What a desk is, on its own Actor: the built agent's side of it.
          let desk: string | undefined;
          if (unit === "desk" && !script.noCapability) {
            const { actorId, credential } = await ctx.slots.actors.call.create({ name });
            const client = await connect({
              hubUrl: server.url,
              actorId,
              credential: credential as string,
              exports: { capability },
              start(own) {
                own.exports.capability.implement({
                  state: () => ({
                    state: "connected" as const,
                    surfaces: [{ surface: "top", protocol: "stand-in@1", operate: true }],
                  }),
                  live: ({ surface }) => ({
                    url: `ws://127.0.0.1:9/${surface}`,
                    protocol: "stand-in@1",
                    expiresAt: new Date().toISOString(),
                  }),
                });
              },
            });
            leaving.push(() => client.close());
            made.push({ slot: "", connection: actorId, client });
            desk = actorId;
          }
          const instance = `inst-${crypto.randomUUID()}`;
          held.set(instance, made);
          // One made before units is known by its connection.
          for (const { connection } of made) held.set(connection, made);
          return {
            instance,
            ...(desk
              ? {
                  capability: {
                    ...(script.noActor ? {} : { actor: desk }),
                    ...(script.noActor || script.withPlugins
                      ? { plugins: [{ name: "memory" }] }
                      : {}),
                    rows: script.rows ?? {
                      where: [{ label: "Where", value: "By the window", note: "Where it stands" }],
                    },
                  },
                }
              : {}),
            connections: made
              .filter(({ connection }) => connection !== desk)
              .map(({ slot, connection }) => ({
                slot,
                connection,
                target: "a stand-in server",
              })),
            results:
              unit === "machine" && !script.noResults
                ? [{ kind: "computer", handle: "computer-handle" }]
                : [],
          };
        },
        status: ({ instance }) => {
          const made = held.get(instance);
          if (!made) throw new Refused("unknown", "Not held.");
          return {
            state: "connected" as const,
            surfaces: [{ surface: "screen", protocol: "stand-in@1", operate: true }],
            ...(script.now ? { now: script.now as never } : {}),
            connections: made
              .filter(({ slot }) => slot !== "")
              .map(({ connection }) => ({
                connection,
                state: "connected" as const,
                tools: [{ name: "read" }],
              })),
          };
        },
        live: ({ instance, surface, mode }) => {
          if (!held.has(instance) || surface !== "screen")
            throw new Refused("unknown", "Nothing like that here.");
          return {
            url: `ws://127.0.0.1:9/live/${instance}/${mode}`,
            protocol: "stand-in@1",
            expiresAt: new Date(Date.now() + 60_000).toISOString(),
          };
        },
        async remove({ instance }) {
          const made = held.get(instance);
          if (!made) throw new Refused("unknown", "Not held.");
          failing("unit.remove");
          given.removed.push(instance);
          for (const { connection, client } of made) {
            client.close();
            await ctx.slots.actors.call.close({ actorId: connection });
          }
          held.delete(instance);
          for (const { connection } of made) held.delete(connection);
          return {};
        },
      });
    },
  });
  leaving.push(() => unitsClient.close());

  // A provider is connected by exposing its export to management; nothing else says so.
  for (const actor of [agentActor.actorId, unitsActor.actorId])
    await person.slots.grants.call.expose({
      provider: actor,
      export: "provider",
      to: management.actorId,
    });
  await person.slots.grants.call.expose({
    provider: agentActor.actorId,
    export: "capabilities",
    to: management.actorId,
  });

  const callerActor = hub.state.createActor(PERSON, {
    name: "Caller",
    bindings: ["agents", "connections", "skills"].map((slot) => ({
      slot,
      provider: management.actorId,
      export: slot,
    })),
  });
  const caller = await connect({
    hubUrl: server.url,
    actorId: callerActor.actorId,
    credential: callerActor.credential as string,
    slots: { agents, connections, skills },
  });
  leaving.push(() => caller.close());
  await until(
    () => caller.slots.agents.bound && caller.slots.connections.bound && caller.slots.skills.bound,
  );
  for (
    let i = 0;
    (await caller.slots.agents.call.providers({})).providers.length < 1 ||
    (await caller.slots.agents.call.units({})).units.length < 1 + UNITS.length;
    i++
  ) {
    assert.ok(i < 300, "the providers never showed");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }

  const openActors = async () =>
    (await person.slots.actors.call.list({})).actors
      .filter((a) => a.state !== "closed")
      .map((a) => a.actorId)
      .sort();
  const bindingsOf = async (actor: string) =>
    (await person.slots.bindings.call.list({ actor })).bindings;
  /** A connection the person made, to pick. */
  const picked = async () =>
    (
      await caller.slots.connections.call.create({
        provider: unitsActor.actorId,
        kind: "stand-in",
        params: {},
        name: "Search",
      })
    ).connection;
  /** How many lists of what is mounted on an agent its provider was given. */
  const listed = (agent: string) => given.lists.filter((one) => one.agent === agent).length;
  /** What is mounted on an agent, as its provider was last given it, read as its settings were. */
  const agentChannel = (agent: string) => ({
    slots: {
      settings: {
        get bound() {
          return listed(agent) > 0;
        },
        call: {
          get: async (_: object) => ({
            mounted: (given.lists.findLast((one) => one.agent === agent)?.mounted ?? []) as Root[],
          }),
        },
      },
    },
  });
  const base = { provider: agentActor.actorId, creatable: "plain" };
  const unit = (id: string, values?: Record<string, string | boolean>, more?: object) => ({
    provider: unitsActor.actorId,
    unit: id,
    ...(values ? { values } : {}),
    ...more,
  });
  const own = (id: string, values: object) => ({
    provider: management.actorId,
    unit: id,
    values,
  });
  const makeStack = async (units: object[], name = "Fay", more: object = {}) =>
    (await caller.slots.agents.call.create({ stack: { base, units }, name, ...more } as never))
      .agent;
  /** A unit that makes a connection and comes with a skill, and a connection the person made. */
  const makeFull = (connection: string, name = "Fay") =>
    makeStack(
      [unit("files", { folder: "/work" }), own("connection", { connection, slot: "search" })],
      name,
    );
  /** Management stopped and started on its records, as a new release would be. */
  const restart = async (edit: (kept: Record<string, never>) => void | Promise<void>) => {
    await manager.close();
    const path = join(dir, "manager.json");
    const kept = JSON.parse(readFileSync(path, "utf8"));
    await edit(kept);
    writeFileSync(path, JSON.stringify(kept));
    manager = await startManagement();
    await until(() => caller.slots.agents.bound);
    for (
      let i = 0;
      (await caller.slots.agents.call.units({})).units.length < 1 + UNITS.length;
      i++
    ) {
      assert.ok(i < 300, "the units never came back");
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  };
  /**
   * An agent leaves and comes back offering its chats as `offered`, and taking `slots`, as a new
   * release's would.
   */
  const rejoin = async (
    agent: string,
    offered: Interface,
    more: Record<string, Interface> = {},
    slots: Record<string, Interface> = {},
  ) => {
    running.get(agent)?.close();
    const client = await connect({
      hubUrl: server.url,
      actorId: agent,
      credential: credentials.get(agent) as string,
      slots,
      exports: { chat: offered, ...more },
      start(own) {
        contexts.set(agent, own as never);
      },
    });
    running.set(agent, client as never);
    leaving.push(() => client.close());
    return client;
  };
  /** What is exposed to an agent at a slot, once it has heard of it. */
  const exposedTo = async <T>(agent: string, slot: string) => {
    await until(() =>
      Boolean(
        contexts
          .get(agent)
          ?.exposed()
          .some((one) => one.slot === slot),
      ),
    );
    return contexts
      .get(agent)
      ?.exposed()
      .find((one) => one.slot === slot)?.call as T;
  };
  /** One of the person's own slots made at run time, as a page would call it. */
  const personSlot = async <T>(slot: string) => {
    await until(() => person.exposed().some((one) => one.slot === slot));
    return person.exposed().find((one) => one.slot === slot)?.call as T;
  };
  return {
    hubUrl: server.url,
    mountedOn,
    restart,
    rejoin,
    /** The agent provider leaves, as when its program stops. */
    leaveAgents: async () => {
      agentsProvider.close();
      await agentsProvider.closed;
    },
    /** An agent's connection goes, as when its provider stops. */
    leave: (agent: string) => running.get(agent)?.close(),
    exposedTo,
    personSlot,
    chats,
    hub,
    person,
    dir,
    script,
    logged,
    warned,
    given,
    listed,
    agentActor,
    unitsActor,
    management,
    base,
    unit,
    own,
    makeStack,
    calls: {
      agents: caller.slots.agents.call,
      connections: caller.slots.connections.call,
      skills: caller.slots.skills.call,
    },
    openActors,
    bindingsOf,
    picked,
    agentChannel,
    makeFull,
    callerActor,
  };
}

/**
 * The Computer unit's whole form where no container can be made here: none among what it's made
 * as, or one greyed.
 */
const withContainer = (unit: (typeof UNITS)[number], container: "none" | "greyed") =>
  unit.id !== "computer"
    ? unit
    : {
        ...unit,
        form: unit.form.map((field) =>
          field.id !== "made"
            ? field
            : {
                ...field,
                options: (
                  (field.options ?? []) as readonly { value: string; title: string }[]
                ).flatMap((option) =>
                  option.value !== "container"
                    ? [option]
                    : container === "none"
                      ? []
                      : [{ ...option, unavailable: "The provider here can't make containers." }],
                ),
              },
        ),
      };
/**
 * The Computer unit as it states this computer: no question of which computer, and what can't be
 * had here, its screen and the person's browser, never shown, as its `visible` names itself.
 */
const statedComputer = (unit: (typeof UNITS)[number]) =>
  unit.id !== "computer"
    ? unit
    : {
        ...unit,
        form: unit.form
          .filter((field) => ["access", "screen", "ownBrowser"].includes(field.id))
          .map((field) =>
            field.id === "access" ? field : { ...field, visible: { field: field.id, in: ["on"] } },
          ),
      };
export type ToolsCalls = Slot<typeof tools>["call"];
export const readSkill = (calls: ToolsCalls, input: object) =>
  calls.call({ name: "skill", arguments: input as never });

export type ToolCalls = {
  list(input: object): Promise<{
    tools: { name: string; inputSchema: Record<string, never> }[];
  }>;
  call(input: { name: string; arguments: object }): Promise<{ output: string; failed?: true }>;
};

/** An agent's conversations, as another agent reaches them. */
export type ChatCalls = Slot<typeof chat>["call"];

/** Templates to delegate with, and a parent holding an agents unit filled in as asked. */
export async function delegating(t: test.TestContext) {
  const s = await setup(t);
  const on = { provider: "Agents", creatable: "plain" };
  for (const [id, units] of Object.entries({
    helper: [],
    prefilled: [{ provider: "Units", unit: "files", values: { folder: "/prefilled" } }],
    worker: [{ provider: "Units", unit: "computer", values: { access: "terminal" } }],
    locked: [{ provider: "Units", unit: "vault" }],
    deputy: [
      {
        provider: "Management",
        unit: "control",
        values: { templates: ["helper", "worker"], limit: 8, depth: 3, access: "files" },
      },
    ],
  }))
    await s.calls.agents.saveTemplate({
      id,
      title: id,
      description: `The ${id}.`,
      base: on,
      units,
    });
  const agentsUnit = (values: object) => s.own("control", values);
  const parent = async (values: object, computer?: object, name = "Parent") => {
    const agent = await s.makeStack(
      [...(computer ? [s.unit("computer", computer as never)] : []), agentsUnit(values)],
      name,
    );
    return { agent, tools: await s.exposedTo<ToolCalls>(agent, "control") };
  };
  const made = async (tools: ToolCalls, name: string, args: object) => {
    const answer = await tools.call({ name, arguments: args });
    assert.equal(answer.failed, undefined, answer.output);
    return JSON.parse(answer.output).agent as string;
  };
  const names = async (tools: ToolCalls) => (await tools.list({})).tools.map((one) => one.name);
  return { ...s, agentsUnit, parent, made, names };
}

/** A page on the Hub, bound to management's `agents@2`. */
export async function agents2Caller(s: Awaited<ReturnType<typeof setup>>, t: test.TestContext) {
  const actor = s.hub.state.createActor(PERSON, {
    name: "A page",
    bindings: [{ slot: "agents2", provider: s.management.actorId, export: "agents2" }],
  });
  const page = await connect({
    hubUrl: s.hubUrl,
    actorId: actor.actorId,
    credential: actor.credential as string,
    slots: { agents2 },
  });
  t.after(() => page.close());
  await until(() => page.slots.agents2.bound);
  return page.slots.agents2.call;
}
