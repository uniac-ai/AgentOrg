// The stable endpoints used by management and the owner. Executor discovery and
// individual agent sessions have different lifetimes and failure boundaries.
import type { Hub } from "@agentorg/hub";
import { agentControl, capabilityProvider, kv, PERSON, placement } from "@agentorg/interfaces";

import { Refused } from "@agentorg/sdk";
import { connect } from "@agentorg/sdk/client";
import { allocation } from "./allocation.js";
import { AgentData } from "./data.js";
import { type Choice, createExecutors, type Executors } from "./executors.js";
import { type LocalProvider, startLocalProvider } from "./local-provider.js";
import type { ProgramKit } from "./programs.js";
import { createSessions } from "./sessions.js";

export async function startPlacement(
  kit: ProgramKit,
  hub: Hub,
  options: { managed?: boolean } = {},
) {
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
        catalogChanged: kit.catalogChanged,
      });
      sessions = createSessions(hub, id, data, executors, options.managed);
      const { records, record, serial, active, place, control, release, store } = sessions;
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
              active: sessions.assigned(r.agent) && active(r),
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
        get: (input, { caller }) => store(caller, false).get(input),
        set: (input, { caller }) => store(caller).set(input),
        delete: (input, { caller }) => store(caller).delete(input),
        list: (input, { caller }) => store(caller, false).list(input),
      });
      ctx.exports.provider.implement({
        ...allocation(hub, data, executors, sessions),
        mounted: ({ agent, mounted }, { caller }) => sessions.deliver(agent, mounted, caller),
        status: ({ agent }) => sessions.status(agent),
        start: ({ agent }) => serial(agent, sessions.start),
        stop: ({ agent }) => serial(agent, sessions.stop),
        models: ({ agent }) => control(record(agent), (m) => m.run.models({ agent })),
        setModel: (input) => serial(input.agent, (r) => control(r, (m) => m.run.setModel(input))),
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
        mount: (input) => serial(input.agent, (r) => control(r, (m) => m.plugins.mount(input))),
        unmount: (input) =>
          serial(input.agent, async (r) => {
            // Execution plugins live only in the assigned Cordis context. With no
            // assignment, removal from the confirmed tree is already sufficient.
            if (sessions.removed(r, input.mounted)) return {};
            return control(r, (m) => m.plugins.unmount(input));
          }),
        status: (input) => control(record(input.agent), (m) => m.plugins.status(input)),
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
    startLocalProvider: ((local, start) => {
      if (!options.managed) throw new Error("Local setup requires managed placement.");
      return startLocalProvider(hub, id, data, executors, local, start);
    }) satisfies LocalProvider,
    register: (executor: string) => executors.register(executor),
    current: (choice: Choice) => executors.current(choice),
    managerFor: (actor: string, credential: string) => sessions.managerFor(actor, credential),
    leaseExecutor: (actor: string) => sessions.leaseExecutor(actor),
    assigned: (agent: string) => sessions.assigned(agent),
    assignment: (agent: string): AbortSignal | undefined => sessions.assignment(agent),
    ready: (executor: string) => executors.ready(executor),
  };
}
