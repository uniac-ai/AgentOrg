// The stable endpoints used by management and the owner. Executor discovery and
// individual agent sessions have different lifetimes and failure boundaries.
import type { Hub } from "@agentorg/hub";
import { agentControl, capabilityProvider, kv, PERSON, placement } from "@agentorg/interfaces";
import { Refused } from "@agentorg/sdk";
import { connect } from "@agentorg/sdk/client";
import { AgentData } from "./data.js";
import { createExecutors, type Executors } from "./executors.js";
import type { ProgramKit } from "./programs.js";
import { createSessions } from "./sessions.js";

export async function startPlacement(kit: ProgramKit, hub: Hub) {
  const { state } = hub;
  const owner = await kit.identity("placement", "AgentOrg", []);
  const id = owner.actorId;
  const data = new AgentData(kit.dirOf("agent-state.db"));
  let executors: Executors;
  let sessions: ReturnType<typeof createSessions>;
  const close = async () => {
    executors?.close();
    await sessions?.close();
  };
  const client = await connect({
    hubUrl: kit.hubUrl,
    ...owner,
    exports: { provider: agentControl, capabilities: capabilityProvider, state: kv, placement },
    log: kit.programLog,
    start(ctx) {
      executors = createExecutors(hub, id, data, ctx, {
        restore: (executor) => sessions.restore(executor),
        release: (executor) => sessions.detach(executor),
        lost: (executor) => sessions.lost(executor),
        offersChanged: () => kit.offersChanged(),
      });
      sessions = createSessions(hub, id, data, executors);
      const { records, record, serial, active, place, machine, release, store } = sessions;
      const person = (caller: string) => {
        if (caller !== PERSON)
          throw new Refused("forbidden", "Only the person can choose placement.");
      };
      ctx.exports.placement.implement({
        async register({ executor }, { caller }) {
          person(caller);
          await executors.register(executor);
          return {};
        },
        list(_, { caller }) {
          person(caller);
          return {
            executors: executors.list(),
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
          await executors.detach(executor);
          return {};
        },
      });
      ctx.exports.state.implement({
        get: (input, { caller }) => store(caller).get(input),
        set: (input, { caller }) => store(caller).set(input),
        delete: (input, { caller }) => store(caller).delete(input),
        list: (input, { caller }) => store(caller).list(input),
      });
      ctx.exports.provider.implement({
        creatable: () => ({
          creatables: [
            ...new Map(
              executors
                .connected()
                .reverse()
                .map(([, m]) => [m.definition.id, m.definition]),
            ).values(),
          ],
        }),
        async allocate({ name, creatable, answers }) {
          const found = executors.connected().find(([, m]) => m.definition.id === creatable);
          if (!found) throw new Refused("unknown", "No executor offers that agent.");
          const [executor, { definition }] = found;
          if (definition.asks.some((ask) => !ask.optional && !Object.hasOwn(answers, ask.id)))
            throw new Refused("invalid", "A required answer is missing.");
          const model = executors.modelOf(executor);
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
        mounted: ({ agent, mounted }) => serial(agent, (r) => sessions.mounted(r, mounted)),
        status: ({ agent }) => sessions.status(agent),
        start: ({ agent }) =>
          serial(agent, async (r) => {
            // A refused start must never arm a stopped agent for an unattended restart.
            if (!active(r)) await place(r, r.executor);
            if (r.stopped) {
              await machine(r).run.start({ agent });
              if (!records.has(agent)) throw new Refused("unknown", "Unknown agent.");
              r.stopped = false;
              data.save(r);
            }
            return {};
          }),
        stop: ({ agent }) =>
          serial(agent, async (r) => {
            r.stopped = true;
            data.save(r);
            if (active(r)) await machine(r).run.stop({ agent });
            else if (executors.get(r.executor)) await place(r, r.executor);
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
              executors.connected().flatMap(([, m]) => m.offers.map((o) => [o.id, o] as const)),
            ).values(),
          ],
        }),
        mount: (input) => serial(input.agent, (r) => machine(r).plugins.mount(input)),
        unmount: (input) =>
          serial(input.agent, async (r) => {
            // Execution plugins live only in the assigned Cordis context. With no
            // assignment, removal from the confirmed tree is already sufficient.
            if (sessions.removed(r, input.mounted)) return {};
            return machine(r).plugins.unmount(input);
          }),
        status: (input) => machine(record(input.agent)).plugins.status(input),
        skill: () => {
          throw new Refused("unknown", "Execution plugins supply no skill files.");
        },
      });
    },
  }).catch(async (error) => {
    await close();
    data.close();
    throw error;
  });
  kit.closers.unshift(async () => {
    try {
      await close();
    } finally {
      client.close();
      await client.closed;
      data.close();
    }
  });
  state.expose(PERSON, { provider: id, export: "placement", to: PERSON, as: "placement" });
  return {
    id,
    data,
    register: (executor: string) => executors.register(executor),
    ready: (executor: string) => executors.ready(executor),
  };
}
