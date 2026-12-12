// Management and the person talk to this coordinator actor. Each assignment gives an
// executor access to one agent, without granting access to the coordinator’s directory.
import { setTimeout as delay } from "node:timers/promises";
import type { Hub } from "@agentorg/hub";
import {
  agentControl,
  agentExecution,
  capabilityProvider,
  kv,
  PERSON,
  placement,
} from "@agentorg/interfaces";
import { describeInterface, Refused, type Slot } from "@agentorg/sdk";
import { connect } from "@agentorg/sdk/client";
import { AgentData, type RecordOfAgent } from "./data.js";
import type { ProgramKit } from "./programs.js";

type Execution = Slot<typeof agentExecution>["call"];
type Caps = Slot<typeof capabilityProvider>["call"];
type Machine = {
  run: Execution;
  plugins: Caps;
  definition: Awaited<ReturnType<Execution["describe"]>>["creatable"];
  offers: Awaited<ReturnType<Caps["capabilities"]>>["capabilities"];
};
const absent = () => new Refused("not_connected", "Connect an execution provider first.");
const exportsOfControl = {
  provider: agentControl,
  capabilities: capabilityProvider,
  state: kv,
  placement,
};

export async function startPlacement(kit: ProgramKit, hub: Hub) {
  const { state } = hub;
  const owner = await kit.identity("placement", "AgentOrg", []);
  const id = owner.actorId;
  const data = new AgentData(kit.dirOf("agent-state.db"));
  const records = new Map(data.agents().map((r) => [r.agent, r]));
  // Stored mounts are useful for preflight. On a coordinator restart, execution must
  // wait for management to restore its tool bindings and confirm the current tree.
  const confirmed = new Set<string>();
  const machines = new Map<string, Machine>();
  const detaching = new Set<string>();
  const stores = new Map<string, ReturnType<AgentData["assign"]>>();
  const queues = new Map<string, Promise<unknown>>();
  let closing = false;
  function record(agent: string) {
    const value = records.get(agent);
    if (!value) throw new Refused("unknown", "Unknown agent.");
    return value;
  }
  function serial<T>(agent: string, op: (r: RecordOfAgent) => Promise<T>) {
    const task = (queues.get(agent) ?? Promise.resolve()).then(() => op(record(agent)));
    const settled = task.catch(() => {});
    queues.set(agent, settled);
    void settled.then(() => {
      if (queues.get(agent) === settled) queues.delete(agent);
    });
    return task;
  }
  function fence(r: RecordOfAgent) {
    hub.revoke(r.agent);
    data.revoke(r.agent);
    const scope = r.scope;
    delete r.scope;
    if (scope) {
      stores.delete(scope);
      if (state.actor(scope).state !== "closed") state.closeActor(PERSON, scope);
    }
    if (records.has(r.agent)) data.save(r);
  }
  function retire(agent: string) {
    const r = records.get(agent);
    if (!r) return;
    records.delete(agent);
    confirmed.delete(agent);
    fence(r);
    data.remove(agent);
  }
  for (const r of records.values()) {
    if (state.actor(r.agent).state === "closed") retire(r.agent);
    else if (r.scope) fence(r);
  }
  const stopWatching = state.onActorClosed(retire);
  // The executor channel and the agent channels can fail independently. Dropping the
  // executor ends every assignment it held, even if its other sockets are still open.
  const stopDisconnect = hub.onDisconnected((executor) => {
    if (!machines.delete(executor)) return;
    for (const r of records.values()) {
      if (r.executor === executor && r.scope) fence(r);
    }
  });
  function active(r: RecordOfAgent) {
    return (
      !!r.scope &&
      stores.has(r.scope) &&
      hub.connected(r.scope) &&
      hub.connected(r.agent) &&
      hub.connected(r.executor)
    );
  }
  function machine(r: RecordOfAgent) {
    const m = machines.get(r.executor);
    if (!m || !active(r)) throw absent();
    return m;
  }
  function allowed(r: RecordOfAgent, executor: string) {
    const m = machines.get(executor);
    if (
      !m ||
      detaching.has(executor) ||
      !hub.connected(executor) ||
      m.definition.id !== r.creatable
    )
      throw absent();
    const offered = new Set(m.offers.map((o) => o.id));
    if (r.mounted?.some((root) => root.provider === id && !offered.has(root.capability)))
      throw new Refused("unavailable", "This executor lacks a mounted plugin.");
    const model = state.binding(executor, "model");
    if (!model) throw new Refused("unavailable", "This executor has no model binding.");
    return { m, model };
  }
  async function release(r: RecordOfAgent) {
    const scope = r.scope;
    if (!scope) return;
    try {
      const current = machines.get(r.executor);
      if (current && hub.connected(r.executor))
        await current.run.revoke({ agent: r.agent, store: scope });
    } finally {
      fence(r);
    }
  }
  async function place(r: RecordOfAgent, executor: string) {
    if (closing) throw absent();
    if (r.executor === executor && active(r)) return;
    // Validate BEFORE draining a healthy assignment, then recheck after awaiting its release.
    allowed(r, executor);
    await release(r);
    const { m, model } = allowed(r, executor);
    if (closing || !records.has(r.agent)) throw absent();
    const { agent } = r;
    const current = state.binding(agent, "model");
    if (current?.provider !== model.provider || current.export !== model.export) {
      if (current) state.unbind(PERSON, agent, "model");
      state.bind(PERSON, {
        consumer: agent,
        slot: "model",
        provider: model.provider,
        export: model.export,
      });
    }
    // A fresh caller identity per assignment prevents delayed calls, including after A→B→A.
    const scope = state.createActor(PERSON, {
      name: "Agent storage",
      bindings: [{ slot: "state", provider: id, export: "state" }],
    }).actorId;
    r.scope = scope;
    r.executor = executor;
    data.save(r);
    stores.set(scope, data.assign(agent));
    try {
      await m.run.assign({
        agent,
        instructions: r.instructions,
        answers: r.answers,
        credential: hub.lease(agent),
        store: scope,
        access: hub.lease(scope),
        stopped: r.stopped,
        ...(confirmed.has(agent) && r.mounted ? { mounted: r.mounted } : {}),
      });
      if (!active(r) || !records.has(agent)) throw absent();
    } catch (error) {
      fence(r);
      throw error;
    }
  }

  const store = (caller: string) => {
    const handle = stores.get(caller);
    if (!handle) throw new Refused("forbidden", "The assignment has ended.");
    return handle;
  };
  let registerWorker!: (executor: string) => Promise<void>;
  const client = await connect({
    hubUrl: kit.hubUrl,
    ...owner,
    exports: exportsOfControl,
    log: kit.programLog,
    start(ctx) {
      async function register(executor: string) {
        if (closing || detaching.has(executor) || !hub.connected(executor)) throw absent();
        if (!state.binding(executor, "model"))
          throw new Refused("unavailable", "The executor has no model binding.");
        for (const name of ["execution", "capabilities"])
          state.expose(PERSON, { provider: executor, export: name, to: id });
        const exposing = () => ctx.exposed().filter((slot) => slot.provider.actor === executor);
        const find = (name: string, iface: typeof agentExecution | typeof capabilityProvider) => {
          const description = describeInterface(iface);
          return exposing().find(
            (s) =>
              s.provider.export === name &&
              s.described.id === description.id &&
              s.described.hash === description.hash,
          )?.call;
        };
        // Only explicit grants made by the owner expose these two exports. Hello and the
        // corresponding binding notices can arrive in either order.
        for (let n = 0; n < 100; n++) {
          const run = find("execution", agentExecution) as unknown as Execution | undefined;
          const plugins = find("capabilities", capabilityProvider) as unknown as Caps | undefined;
          if (run && plugins) {
            const { creatable: definition } = await run.describe({});
            const { capabilities: offers } = await plugins.capabilities({});
            if (closing || detaching.has(executor) || !hub.connected(executor)) throw absent();
            machines.set(executor, { run, plugins, definition, offers });
            data.register(executor, true);
            for (const r of records.values())
              if (r.executor === executor)
                await serial(r.agent, async (x) => {
                  if (x.executor === executor) await place(x, executor);
                });
            return;
          }
          await delay(10);
        }
        throw absent();
      }
      registerWorker = register;
      const person = (caller: string) => {
        if (caller !== PERSON)
          throw new Refused("forbidden", "Only the person can choose placement.");
      };
      ctx.exports.placement.implement({
        async register({ executor }, { caller }) {
          person(caller);
          await register(executor);
          return {};
        },
        list(_, { caller }) {
          person(caller);
          return {
            executors: data.computers().map((executor) => ({
              executor,
              connected: machines.has(executor) && hub.connected(executor),
            })),
            assignments: [...records.values()].map((r) => ({
              agent: r.agent,
              executor: r.executor,
              stopped: r.stopped,
              active: active(r),
            })),
          };
        },
        async move({ agent, executor }, { caller }) {
          person(caller);
          await serial(agent, (r) => place(r, executor));
          return {};
        },
        async detach({ executor }, { caller }) {
          person(caller);
          if (detaching.has(executor))
            throw new Refused("state", "This executor is already disconnecting.");
          detaching.add(executor);
          try {
            await Promise.all(
              [...records.values()]
                .filter((r) => r.executor === executor)
                .map((r) =>
                  serial(r.agent, async (x) => {
                    if (x.executor === executor) await release(x);
                  }),
                ),
            );
            machines.delete(executor);
            data.register(executor, false);
            for (const b of state.bindings(id))
              if (
                b.exposed &&
                b.provider === executor &&
                ["execution", "capabilities"].includes(b.export)
              )
                state.unexpose(PERSON, id, b.slot);
            return {};
          } finally {
            detaching.delete(executor);
          }
        },
      });
      ctx.exports.state.implement({
        get: (input, { caller }) => store(caller).get(input),
        set: (input, { caller }) => store(caller).set(input),
        delete: (input, { caller }) => store(caller).delete(input),
        list: (input, { caller }) => store(caller).list(input),
      });
      const connected = () =>
        [...machines].filter(([actor]) => hub.connected(actor) && !detaching.has(actor));
      ctx.exports.provider.implement({
        creatable: () => ({
          creatables: [
            ...new Map(
              connected()
                .reverse()
                .map(([, m]) => [m.definition.id, m.definition]),
            ).values(),
          ],
        }),
        async allocate({ name, creatable, answers }) {
          const found = connected().find(([, m]) => m.definition.id === creatable);
          if (!found) throw new Refused("unknown", "No executor offers that agent.");
          const [executor, { definition }] = found;
          if (definition.asks.some((ask) => !ask.optional && !Object.hasOwn(answers, ask.id)))
            throw new Refused("invalid", "A required answer is missing.");
          const model = state.binding(executor, "model");
          if (!model) throw absent();
          const agent = state.createActor(PERSON, {
            name,
            bindings: [{ slot: "model", provider: model.provider, export: model.export }],
          }).actorId;
          const r = {
            agent,
            executor,
            creatable,
            instructions: definition.instructions,
            answers,
            stopped: false,
          };
          records.set(agent, r);
          try {
            data.save(r);
            await serial(agent, (x) => place(x, executor));
            return { agent, chat: "chat" };
          } catch (error) {
            state.closeActor(PERSON, agent);
            throw error;
          }
        },
        mounted: ({ agent, mounted }) =>
          serial(agent, async (r) => {
            r.mounted = mounted;
            data.save(r);
            confirmed.add(agent);
            if (active(r)) await machine(r).run.mounted({ agent, mounted });
            return {};
          }),
        status: async ({ agent }) => {
          const r = record(agent);
          if (!active(r))
            return { state: "down" as const, detail: "Its executor is disconnected." };
          return machine(r).run.status({ agent });
        },
        start: ({ agent }) =>
          serial(agent, async (r) => {
            r.stopped = false;
            data.save(r);
            if (active(r)) await machine(r).run.start({ agent });
            else await place(r, r.executor);
            return {};
          }),
        stop: ({ agent }) =>
          serial(agent, async (r) => {
            r.stopped = true;
            data.save(r);
            if (active(r)) await machine(r).run.stop({ agent });
            else if (machines.has(r.executor) && hub.connected(r.executor))
              await place(r, r.executor);
            return {};
          }),
        models: ({ agent }) => machine(record(agent)).run.models({ agent }),
        setModel: (input) => serial(input.agent, (r) => machine(r).run.setModel(input)),
        retire: ({ agent }) =>
          serial(agent, async (r) => {
            await release(r);
            state.closeActor(PERSON, agent);
            return {};
          }),
      });
      ctx.exports.capabilities.implement({
        capabilities: () => ({
          capabilities: [
            ...new Map(
              connected().flatMap(([, m]) => m.offers.map((o) => [o.id, o] as const)),
            ).values(),
          ],
        }),
        mount: (input) => serial(input.agent, (r) => machine(r).plugins.mount(input)),
        unmount: (input) => serial(input.agent, (r) => machine(r).plugins.unmount(input)),
        status: (input) => machine(record(input.agent)).plugins.status(input),
        skill: () => {
          throw new Refused("unknown", "Execution plugins supply no skill files.");
        },
      });
    },
  }).catch((error) => {
    stopWatching();
    stopDisconnect();
    data.close();
    throw error;
  });
  kit.closers.unshift(async () => {
    closing = true;
    try {
      await Promise.allSettled([...queues.values()]);
      await Promise.allSettled([...records.values()].map(release));
    } finally {
      client.close();
      await client.closed;
      stopWatching();
      stopDisconnect();
      data.close();
    }
  });
  state.expose(PERSON, { provider: id, export: "placement", to: PERSON, as: "placement" });
  return {
    id,
    data,
    async register(executor: string) {
      await registerWorker(executor);
    },
  };
}
