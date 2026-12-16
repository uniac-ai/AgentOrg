import { chmodSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import {
  agents,
  agents2,
  connections,
  creation,
  hubActors,
  hubBindings,
  hubGrants,
  skills,
  type Template,
  type Template2,
  tools,
} from "@agentorg/interfaces";
import { describeInterface, type Interface, type Log, NotConnected, Refused } from "@agentorg/sdk";
import { connect } from "@agentorg/sdk/client";
import type { z } from "zod";
import { createActivity } from "./activity.js";
import { createAgentEnd } from "./agent.js";
import { createAnswers } from "./answers.js";
import { createBuild, type PlacementAuthority } from "./build.js";
import type { ComputerAuthority } from "./computers.js";
import { createControl } from "./control.js";
import { createHubEnd } from "./hub.js";
import { createMounts } from "./mounts.js";
import { createOffers } from "./offers.js";
import { CONTROL_ROOT, createRecords, holdsControl } from "./records.js";
import { fitted, SKILL_TOOL, skillAsked } from "./settings.js";
import { createSkills, readSkillFolder } from "./skills.js";

const ACTIVITY = "activity.jsonl";

export interface ManagerOptions {
  authority?: PlacementAuthority | undefined;
  computers?: ComputerAuthority;
  hubUrl: string;
  /** Its own Actor, bound to `hub.actors@1`, `hub.grants@1` and `hub.bindings@1`, which make it a manager. */
  actorId: string;
  credential: string;
  /** A private folder of its own, which holds its records and the skills. */
  dir: string;
  /** Templates the app ships. */
  templates?: z.infer<typeof Template>[];
  /** Templates of capabilities the app ships, which `agents@2` offers as capabilities. */
  capabilityTemplates?: z.infer<typeof Template2>[];
  log?: Log;
  /** The live set of agent makers changed. */
  catalogChanged?: () => void;
  /** How long `agents list` waits, at most, for the creations under way. For tests. */
  listWaitMs?: number;
}

export interface Manager {
  /** A local provider changed its catalog without changing its Hub identity. */
  refreshOffers(): void;
  /** Leave the Hub. What it keeps stays. */
  close(): Promise<void>;
}

const quiet: Log = { info() {}, warn() {}, error() {} };
const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

const alreadyGone = (error: unknown) => error instanceof Refused && error.code === "unknown";

/**
 * Run management as an Actor exporting `agents@1`, `connections@1`, `skills@1`, and, as
 * `skillTools`, a `tools@1` whose one tool, `skill`, reads a skill's files, exposed to each agent
 * at `settings`. It keeps only what the Hub can't know. A provider is connected by exposing its
 * export to this Actor: the Hub's slots are the list of them, and what is exposed to an agent is
 * the Hub's bindings. No status is stored, and no secret reaches it to keep. Each agent's provider
 * is given what is mounted on the agent, with `agent.control@1`'s `mounted`: when it is made,
 * whenever that changes, whenever the provider is there anew, and, while it hasn't taken the
 * agent's list, again at whatever shows it may take it now.
 */
export async function startManager(options: ManagerOptions): Promise<Manager> {
  const prepared = await prepareManager(options);
  try {
    await prepared.connect();
    return prepared.start();
  } finally {
    await prepared.close();
  }
}

/** Read once, then allow the coordinator to finish its provider links before hello. */
export async function prepareManager(options: ManagerOptions) {
  const { dir, authority } = options;
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  const kept = createRecords(dir, options.log ?? quiet);
  const made = new Map<string, string>();
  if (authority)
    for (const [agent, record] of Object.entries(kept.records.agents))
      if (record.provider === authority.provider) made.set(agent, record.creatable);
  const initial = authority?.reconcile(options.actorId, made);
  await initial?.ready.catch((error) => {
    initial.close();
    throw error;
  });
  let connection: Awaited<ReturnType<typeof connectManager>> | undefined;
  let used = false;
  let started = false;
  return {
    check() {
      initial?.check(connection ? "person" : "links");
    },
    async connect() {
      if (used) throw new Refused("state", "Management was already prepared.");
      used = true;
      initial?.check("hello");
      connection = await connectManager(options, kept, initial);
    },
    start(): Manager {
      if (!connection || started) throw new Refused("state", "Management is not ready.");
      connection.activate();
      started = true;
      return connection;
    },
    async close() {
      if (started) return;
      used = true;
      initial?.close();
      await connection?.close();
      connection = undefined;
    },
  };
}

async function connectManager(
  options: ManagerOptions,
  kept: ReturnType<typeof createRecords>,
  initial: ReturnType<PlacementAuthority["reconcile"]> | undefined,
) {
  const log = options.log ?? quiet;
  const { dir } = options;
  const {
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
  } = kept;
  const library = createSkills(join(dir, "skills"));
  const activity = createActivity(join(dir, ACTIVITY));

  let refreshOffers = () => {};
  let joined: (() => void) | undefined;
  let cleanup: Promise<void> | undefined;
  const client = await connect({
    hubUrl: options.hubUrl,
    actorId: options.actorId,
    credential: options.credential,
    slots: { actors: hubActors, grants: hubGrants, bindings: hubBindings },
    exports: {
      agents,
      agents2,
      connections,
      creation,
      skills,
      tools,
      skillTools: tools,
      ...(options.computers && { computerActors: hubActors }),
    },
    log,
    start(ctx) {
      const hub = {
        actors: ctx.slots.actors.call,
        grants: ctx.slots.grants.call,
        bindings: ctx.slots.bindings.call,
      };
      const hubEnd = createHubEnd({
        self: options.actorId,
        managedProvider: options.authority?.provider,
        computers: options.computers,
        hub,
        records,
        save,
        log,
      });
      /** The providers of an interface exposed to this Actor now. */
      const exposed = <T>(iface: Interface) => {
        const { id, hash } = describeInterface(iface);
        return ctx
          .exposed()
          .filter(
            ({ described, provider }) =>
              described.id === id &&
              described.hash === hash &&
              (!hubEnd.computers?.family(provider.actor) ||
                (hubEnd.computers.available(provider.actor) &&
                  (provider.export === "provider" || provider.export === "capabilities"))),
          )
          .map(({ provider, call }) => ({ actor: provider.actor, call: call as unknown as T }));
      };
      /** What every one of these answers; one that doesn't is logged and left out. */
      const fromEach = async <T, R>(list: T[], read: (one: T) => Promise<R>) =>
        (await Promise.allSettled(list.map(read))).flatMap((result) => {
          if (result.status === "fulfilled") return [result.value];
          log.warn(`A provider didn't answer: ${messageOf(result.reason)}`);
          return [];
        });
      const capabilityEnd = createMounts({
        self: options.actorId,
        exposed,
        hub: hubEnd,
        records,
        save,
        log,
        recordOf,
        instanceOf,
        unitMaking,
        fromEach,
        serial: (agent, work) => build.serial(agent, work),
        // The agent end is made next: read as each is called.
        changed: (agent) => agentEnd.changed(agent),
        give: (agent) => agentEnd.give(agent),
        wire: (agent, record, root, made, skillOf) =>
          build.wireMade(agent, record, root, made, skillOf),
        unwire: (agent, record, root) => build.unwireMade(agent, record, root),
        unreachControl: async (agent) => {
          await hubEnd.unreachControl(agent);
          await hubEnd.unreachAgents(agent);
        },
        settleControl: (record, given, by) => build.settleControl(record, given as never, by),
        wireControl: (agent, record) => build.wireControl(agent, record),
        nameOf: hubEnd.nameOf,
      });
      const { unitProviders, capabilityProviders, readOffers, removeConnection } = capabilityEnd;
      refreshOffers = readOffers;
      const agentEnd = createAgentEnd({
        self: options.actorId,
        exposed,
        hub: hubEnd,
        library,
        records,
        creating,
        recordOf,
        settingsOf,
        log,
        onOffer: capabilityEnd.onOffer,
        offersRead: capabilityEnd.offersRead,
      });
      const {
        give,
        giveAll,
        giveOwed,
        status: agentStatus,
        start: startAgent,
        stop: stopAgent,
        removeAgent,
      } = agentEnd;

      const build = createBuild({
        self: options.actorId,
        authority: options.authority,
        hub: hubEnd,
        records,
        save,
        library,
        creating,
        log,
        shipped: options.templates ?? [],
        agentEnd,
        capabilityEnd,
        recordOf,
      });

      /**
       * Mount through `mount`, and once control is mounted, have the agent reach the agents its
       * arguments let it, as an AgentOrg control unit added does.
       */
      const mountReaching = async <T extends { mounted: string } | { problems: unknown[] }>(
        agent: string,
        capability: string,
        mount: () => Promise<T>,
      ) => {
        const made = await mount();
        // Control itself, or as one of a template's.
        const control = recordOf(agent).mounted.find((one) => one.capability === CONTROL_ROOT);
        if (
          "mounted" in made &&
          control &&
          (capability === CONTROL_ROOT || control.parent === made.mounted)
        )
          await build.reachAgents((_, reaching) => reaching === agent);
        return made;
      };

      /** Its units and connections go first: if one can't, the agent is here to be tried again. */
      const removeWhole = (agent: string) =>
        build.serial(agent, async () => {
          const record = recordOf(agent);
          await capabilityEnd.unmountAll(agent, record);
          await build.removeAll(agent, record);
          for (const [connection, origin] of Object.entries(records.connections)) {
            if (origin.madeFor !== agent) continue;
            await removeConnection(connection, origin.provider);
            forget(connection);
            save();
          }
          await removeAgent(agent, record.provider);
          delete records.agents[agent];
          // What it wrote or saved is the person's now.
          for (const kept of [records.authors.skills, records.authors.templates])
            for (const [name, author] of Object.entries(kept))
              if (author === agent) delete kept[name];
          save();
          // Those it made are told of it no more.
          await Promise.all(
            Object.entries(records.agents).flatMap(([made, one]) =>
              one.parent?.agent === agent ? [give(made)] : [],
            ),
          );
          return {};
        });
      /**
       * `agents@1`, `agents@2`, `connections@1` and `skills@1` as they answer, behind the gate that
       * control and its offers call.
       */
      const answers = createAnswers({
        self: options.actorId,
        listWaitMs: options.listWaitMs,
        capabilityTemplates: options.capabilityTemplates,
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
        mount: (input, caller) =>
          mountReaching(input.agent, input.capability, () => capabilityEnd.mount(input, caller)),
        // A template is mounted under its id.
        mountTemplate: (input, caller) =>
          mountReaching(input.agent, input.template.id, () =>
            capabilityEnd.mountTemplate(input, caller),
          ),
      });
      const reaching = (agent: string) =>
        void hubEnd
          .reachChats(agent)
          .catch((error) => log.warn(`Reaching a chat: ${messageOf(error)}`));
      const reachChats = () => {
        for (const agent of Object.keys(records.agents)) reaching(agent);
      };
      /**
       * Have every agent hold what its creatable gives it of itself, where it doesn't yet: one pass
       * at a time, and asked again while one runs, one more after it.
       */
      let owning: Promise<void> | undefined;
      let owningAgain = false;
      const owns = () => {
        if (owning) {
          owningAgain = true;
          return;
        }
        owning = (async () => {
          do {
            owningAgain = false;
            await build.holdOwns().catch((error) => {
              if (!alreadyGone(error))
                log.warn(`Holding what agents give themselves: ${messageOf(error)}`);
            });
            // An agent that now holds its own Work is reached by the one that made it.
            await build.reachAgents();
          } while (owningAgain);
        })().finally(() => {
          owning = undefined;
        });
      };
      /**
       * Bring the skills units gave up to date: one pass at a time, and one more after it for
       * whatever asked while it ran.
       */
      let refreshingNow: Promise<void> | undefined;
      let refreshAgain = false;
      const refreshing = () => {
        if (refreshingNow) {
          refreshAgain = true;
          return refreshingNow;
        }
        refreshingNow = (async () => {
          do {
            refreshAgain = false;
            await build
              .refreshSkills()
              .catch((error) => log.warn(`Bringing skills up to date: ${messageOf(error)}`));
          } while (refreshAgain);
        })().finally(() => {
          refreshingNow = undefined;
        });
        return refreshingNow;
      };
      const holding = (actor?: string, snapshot = false) =>
        void (async () => {
          // What a capability provider offers is read again as it comes or goes, and as
          // management starts.
          if (!actor || capabilityProviders().some((one) => one.actor === actor)) readOffers();
          // One that has closed, or isn't back yet, has nothing to reach, and the agent that
          // made it reaches its Work no more until it is back.
          if (actor && !(await hubEnd.actorOf({ actorId: actor })).connected)
            return void (await build.reachAgents((reached) => reached === actor));
          // A unit provider that is back may serve newer skills than were copied here.
          if (actor && unitProviders().some((one) => one.actor === actor)) void refreshing();
          // An agent provider that is back holds nothing of what is mounted on its agents; and
          // any that didn't take a list may take it now.
          if (snapshot) agentEnd.providersChanged();
          else {
            giveAll(actor);
            giveOwed();
          }
          await Promise.all([
            build.holdOwns(actor, true),
            hubEnd.reachHeld(actor),
            hubEnd.reachControl(actor),
            hubEnd.reachSkills(actor),
          ]);
          await build.reachAgents(
            (reached, holder) => !actor || reached === actor || holder === actor,
          );
        })().catch((error) => {
          if (!alreadyGone(error)) log.warn(`Reaching what an agent holds: ${messageOf(error)}`);
        });
      // An agent reaches management's agents@1 no more: what a release before exposed goes as
      // management starts, once it can both read and take off what is exposed.
      const unreaching = () => {
        if (!ctx.slots.grants.bound || !ctx.slots.bindings.bound || cleanup) return;
        cleanup = hubEnd
          .unreachManagement()
          .catch((error) => {
            if (!(error instanceof NotConnected))
              log.warn(`Taking management's agents@1 off agents: ${messageOf(error)}`);
          })
          .finally(() => {
            cleanup = undefined;
          });
      };
      // No managed mounts, Work or queues before hello and the verified handoff.
      // SDK slot notices may already have arrived by then, so consume that snapshot.
      const observe = () => {
        ctx.slots.actors.on("changed", ({ actor }) => {
          reaching(actor);
          holding(actor);
        });
        ctx.slots.actors.onBind(reachChats);
        ctx.slots.grants.onBind(() => holding());
        ctx.slots.grants.onBind(unreaching);
        ctx.slots.bindings.onBind(unreaching);
        ctx.onExposed(owns);
        ctx.onExposed(() => void refreshing());
        ctx.onExposed(readOffers);
        ctx.onExposed(() => {
          if (agentEnd.providersChanged()) options.catalogChanged?.();
        });
      };
      const control = createControl({
        self: options.actorId,
        records,
        creatingCount: () => creating.size,
        catalog: build.catalog,
        boundTo: hubEnd.boundTo,
        templates: build.allTemplates,
        baseProviderNamed: agentEnd.baseProviderNamed,
        serial: build.serial,
        create: (input, caller, child) => build.create(input, caller, child),
        nameOf: hubEnd.nameOf,
        statusOf: agentStatus,
        start: startAgent,
        stop: stopAgent,
        remove: removeWhole,
        person: answers.person,
        hasSkill: (name, caller) => library.has(name) && seesSkill(caller, name),
        templateAuthor: (id) => records.authors.templates[id],
        madeBy: (connection) => records.connections[connection]?.madeBy,
        log: (entry) => activity.add(entry),
      });
      /** Control's own three tools, which list, mount and unmount on the agent and those it made. */
      const offers = createOffers({
        holds: (agent) => {
          const record = records.agents[agent];
          return record !== undefined && holdsControl(record, options.actorId);
        },
        makerOf: (agent) => {
          const record = records.agents[agent];
          return record ? record.parent?.agent : false;
        },
        handler: answers.asControl,
      });

      /**
       * A file of a skill exposed to the agent calling, `SKILL.md` if no `path`: refused `unknown`
       * when the skill isn't exposed to it or has no such file.
       */
      const skillFile = (caller: string, name: string, file?: string) => {
        const text =
          agentOf(caller) && settingsOf(caller).skills.includes(name)
            ? library.read(name, file)
            : undefined;
        if (text === undefined)
          throw new Refused("unknown", `No skill ${name} with that file is exposed to you.`);
        return text;
      };

      // On an existing home calls can arrive immediately after hello. Publish
      // every handler together, only once the owner and manager routes agree.
      const serve = () => {
        if (hubEnd.computers) ctx.exports.computerActors?.implement(hubEnd.computers.actors);
        ctx.exports.tools.implement({
          list: async (_, { caller }) => ({
            tools: [...(await control.list(caller)), ...offers.list(caller)],
          }),
          call: ({ name, arguments: input }, { caller }) =>
            offers.has(name) ? offers.call(caller, name, input) : control.call(caller, name, input),
          // A control call leaves nothing running.
          stop: () => ({}),
        });
        // Its one tool, listed to an agent while a skill it is told of is exposed to it.
        ctx.exports.skillTools.implement({
          list: (_, { caller }) => ({
            tools:
              agentOf(caller) && settingsOf(caller).skills.some((name) => library.has(name))
                ? [SKILL_TOOL]
                : [],
          }),
          call: ({ name, arguments: input }, { caller }) => {
            if (name !== SKILL_TOOL.name) throw new Refused("unknown", `There is no tool ${name}.`);
            const asked = skillAsked(input);
            return { output: fitted(skillFile(caller, asked.name, asked.path)) };
          },
          // Reading leaves nothing running.
          stop: () => ({}),
        });

        ctx.exports.agents.implement(answers.agents);
        ctx.exports.agents2.implement(answers.agents2);
        ctx.exports.creation.implement(answers.creation);

        ctx.exports.connections.implement(answers.connections);

        ctx.exports.skills.implement(answers.skills);
        observe();
      };
      if (!initial) serve();
      else
        joined = () => {
          initial.connect(build.assignmentReady);
          serve();
          reachChats();
          unreaching();
          void refreshing();
          holding(undefined, true);
        };
    },
  });

  return {
    activate: () => joined?.(),
    refreshOffers,
    async close() {
      // The grants and bindings notices may arrive together during restart. Finish
      // the one cleanup already in flight before dropping its reply.
      await cleanup;
      client.close();
      await client.closed;
    },
  };
}
