import { chmodSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import {
  agents,
  agents2,
  connections,
  type FieldValues,
  hubActors,
  hubBindings,
  hubGrants,
  skills,
  type Template,
  type Template2,
  tools,
  type Unit,
} from "@agentorg/interfaces";
import { describeInterface, type Interface, type Log, NotConnected, Refused } from "@agentorg/sdk";
import { connect } from "@agentorg/sdk/client";
import type { z } from "zod";
import { createActivity } from "./activity.js";
import { createAgentEnd } from "./agent.js";
import { createAnswers } from "./answers.js";
import { createControl } from "./control.js";
import { schemaOf, secretsSchemaOf, settle } from "./form.js";
import { createHubEnd } from "./hub.js";
import { createMounts } from "./mounts.js";
import { createOffers } from "./offers.js";
import { CONTROL_ROOT, createRecords, holdsControl } from "./records.js";
import { fitted, SKILL_TOOL, skillAsked } from "./settings.js";
import { createSkills, readSkillFolder } from "./skills.js";
import { createStacks, slotFieldOf } from "./stack.js";

const ACTIVITY = "activity.jsonl";
/** What one agent may add of its own, at most. */
const AGENT_CONNECTIONS = 16;
const AGENT_SKILLS = 32;
const AGENT_SKILL_BYTES = 1024 * 1024;

export interface ManagerOptions {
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
  /** How long `agents list` waits, at most, for the creations under way. For tests. */
  listWaitMs?: number;
}

export interface Manager {
  /** Leave the Hub. What it keeps stays. */
  close(): Promise<void>;
}

const quiet: Log = { info() {}, warn() {}, error() {} };
const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** The slot a connection is made for by the person: no agent has it yet, so it names nothing. */
const PERSON_SLOT = "tools";
const alreadyGone = (error: unknown) => error instanceof Refused && error.code === "unknown";

/**
 * Run management as an Actor exporting `agents@1`, `connections@1`, `skills@1`, and, as
 * `skillTools`, a `tools@1` whose one tool, `skill`, reads a skill's files, exposed to each agent
 * at `settings`. It keeps only what the Hub can't know. A provider is connected by exposing its
 * export to this Actor: the Hub's slots are the list of them, and what is exposed to an agent is
 * the Hub's bindings. No status is stored, and no secret reaches it to keep. Each agent's provider
 * is given what is mounted on the agent, with `agent.provider@2`'s `mounted`: when it is made,
 * whenever that changes, whenever the provider is there anew, and, while it hasn't taken the
 * agent's list, again at whatever shows it may take it now.
 */
export async function startManager(options: ManagerOptions): Promise<Manager> {
  const log = options.log ?? quiet;
  const { dir } = options;
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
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
  } = createRecords(dir, log);
  const library = createSkills(join(dir, "skills"));
  const activity = createActivity(join(dir, ACTIVITY));

  const client = await connect({
    hubUrl: options.hubUrl,
    actorId: options.actorId,
    credential: options.credential,
    slots: { actors: hubActors, grants: hubGrants, bindings: hubBindings },
    exports: {
      agents,
      agents2,
      connections,
      skills,
      tools,
      skillTools: tools,
    },
    log,
    start(ctx) {
      const hub = {
        actors: ctx.slots.actors.call,
        grants: ctx.slots.grants.call,
        bindings: ctx.slots.bindings.call,
      };
      const hubEnd = createHubEnd({ self: options.actorId, hub, records, save, log });
      /** The providers of an interface exposed to this Actor now. */
      const exposed = <T>(iface: Interface) => {
        const { id, hash } = describeInterface(iface);
        return ctx
          .exposed()
          .filter(({ described }) => described.id === id && described.hash === hash)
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
        serial: (agent, work) => stacks.serial(agent, work),
        // The agent end is made next: read as each is called.
        changed: (agent) => agentEnd.changed(agent),
        give: (agent) => agentEnd.give(agent),
        wire: (agent, record, root, made, skillOf) =>
          stacks.wireMade(agent, record, root, made, skillOf),
        unwire: (agent, record, root) => stacks.unwireMade(agent, record, root),
        unreachControl: async (agent) => {
          await hubEnd.unreachControl(agent);
          await hubEnd.unreachAgents(agent);
        },
        settleControl: (record, given, by) => stacks.settleControl(record, given as never, by),
        wireControl: (agent, record) => stacks.wireControl(agent, record),
        nameOf: hubEnd.nameOf,
      });
      const { unitProviders, capabilityProviders, readOffers, removeConnection, connectionStatus } =
        capabilityEnd;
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
        changed,
        status: agentStatus,
        start: startAgent,
        stop: stopAgent,
        removeAgent,
      } = agentEnd;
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

      const stacks = createStacks({
        self: options.actorId,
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
        fromEach,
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
          await stacks.reachAgents((_, reaching) => reaching === agent);
        return made;
      };

      /** Its units and connections go first: if one can't, the agent is here to be tried again. */
      const removeWhole = (agent: string) =>
        stacks.serial(agent, async () => {
          const record = recordOf(agent);
          await capabilityEnd.unmountAll(agent, record);
          await stacks.removeAll(agent, record);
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
      /** `agents@1` and `agents@2` as they answer, behind the gate that control and its offers call. */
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
        library,
        activity,
        fromEach,
        hubEnd,
        agentEnd,
        capabilityEnd,
        stacks,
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
      ctx.slots.actors.on("changed", ({ actor }) => reaching(actor));
      // And for those that connected while management was away, once it can ask.
      ctx.slots.actors.onBind(() => {
        for (const agent of Object.keys(records.agents)) reaching(agent);
      });
      /** The same for the person's slots to what agents hold: made again when one has gone. */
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
            await stacks.holdOwns().catch((error) => {
              if (!alreadyGone(error))
                log.warn(`Holding what agents give themselves: ${messageOf(error)}`);
            });
            // An agent that now holds its own Work is reached by the one that made it.
            await stacks.reachAgents();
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
            await stacks
              .refreshSkills()
              .catch((error) => log.warn(`Bringing skills up to date: ${messageOf(error)}`));
          } while (refreshAgain);
        })().finally(() => {
          refreshingNow = undefined;
        });
        return refreshingNow;
      };
      const holding = (actor?: string) =>
        void (async () => {
          // What a capability provider offers is read again as it comes or goes, and as
          // management starts.
          if (!actor || capabilityProviders().some((one) => one.actor === actor)) readOffers();
          // One that has closed, or isn't back yet, has nothing to reach, and the agent that
          // made it reaches its Work no more until it is back.
          if (actor && !(await hubEnd.actorOf({ actorId: actor })).connected)
            return void (await stacks.reachAgents((reached) => reached === actor));
          // A unit provider that is back may serve newer skills than were copied here.
          if (actor && unitProviders().some((one) => one.actor === actor)) void refreshing();
          // An agent provider that is back holds nothing of what is mounted on its agents; and
          // any that didn't take a list may take it now.
          giveAll(actor);
          giveOwed();
          await Promise.all([
            stacks.holdOwns(actor),
            hubEnd.reachHeld(actor),
            hubEnd.reachControl(actor),
            hubEnd.reachSkills(actor),
          ]);
          await stacks.reachAgents(
            (reached, holder) => !actor || reached === actor || holder === actor,
          );
        })().catch((error) => {
          if (!alreadyGone(error)) log.warn(`Reaching what an agent holds: ${messageOf(error)}`);
        });
      ctx.slots.actors.on("changed", ({ actor }) => holding(actor));
      // And all of them once management can make a slot: what the Hub dropped while it was away.
      ctx.slots.grants.onBind(() => holding());
      // An agent reaches management's agents@1 no more: what a release before exposed goes as
      // management starts, once it can both read and take off what is exposed.
      const unreaching = () =>
        void hubEnd.unreachManagement().catch((error) => {
          if (!(error instanceof NotConnected))
            log.warn(`Taking management's agents@1 off agents: ${messageOf(error)}`);
        });
      ctx.slots.grants.onBind(unreaching);
      ctx.slots.bindings.onBind(unreaching);
      // An agent provider exposed to it says what its agents hold of themselves: an agent made
      // before its creatable gave one holds it from then on.
      ctx.onExposed(owns);
      // And a unit provider exposed to it may serve newer skills than were copied here.
      ctx.onExposed(() => void refreshing());
      // And a capability provider exposed to it, or no longer, changes what is on offer.
      ctx.onExposed(readOffers);
      // And an agent provider exposed to it anew, as at management's start, is given its agents'
      // lists; and any that didn't take a list may take it now.
      ctx.onExposed(agentEnd.providersChanged);
      const control = createControl({
        self: options.actorId,
        records,
        creatingCount: () => creating.size,
        catalog: stacks.catalog,
        boundTo: hubEnd.boundTo,
        templates: stacks.allTemplates,
        baseProviderNamed: agentEnd.baseProviderNamed,
        serial: stacks.serial,
        create: (input, caller, child) => stacks.create(input, caller, child),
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

      ctx.exports.tools.implement({
        list: async (_, { caller }) => ({
          tools: [...(await control.list(caller)), ...offers.list(caller)],
        }),
        call: ({ name, arguments: input }, { caller }) =>
          offers.has(name) ? offers.call(caller, name, input) : control.call(caller, name, input),
        // A control call leaves nothing running.
        stop: () => ({}),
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

      const connectionsAnswering = answers.gate("connections", {
        providers: async () => ({
          providers: (
            await fromEach(unitProviders(), async ({ actor, call }) => ({
              provider: actor,
              name: await hubEnd.nameOf(actor),
              kinds: (
                await call.units({})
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
            throw new Refused(
              "limit",
              `An agent can add at most ${AGENT_CONNECTIONS} connections.`,
            );
          const { call } = named(unitProviders(), provider, "connection provider");
          const unit = (await call.units({})).units.find((one) => one.id === kind);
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
          const applied = await call.apply({
            unit: kind,
            values: settled.values,
            secrets,
            needs: {},
            agent: "person",
            name,
          });
          const [made] = applied.connections;
          if (!made || applied.connections.length !== 1) {
            await call.remove({ instance: applied.instance }).catch(async () => {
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
          const origin = originOf(connection);
          return {
            connection,
            name: await hubEnd.nameOf(connection),
            origin,
            status: await connectionStatus(connection),
          };
        },
        async remove({ connection }, { caller }) {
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
      ctx.exports.connections.implement(connectionsAnswering);

      const skillsAnswering = answers.gate("skills", {
        add: async (input, { caller }) => {
          const agent = agentOf(caller);
          if (agent) {
            // An agent writes a skill of its own: it can't read a folder, or replace one there is.
            if ("path" in input) throw new Refused("forbidden", "An agent gives a skill as files.");
            const named = library.nameOf(input.files);
            if (library.has(named))
              throw new Refused("state", `There is a skill ${named} already.`);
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
      ctx.exports.skills.implement(skillsAnswering);
    },
  });

  return {
    async close() {
      client.close();
      await client.closed;
    },
  };
}
