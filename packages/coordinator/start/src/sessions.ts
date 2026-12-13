// The coordinator owns the agent across assignments. One assignment consists of the
// executor's control channel, the agent's channel and a fresh storage channel. A loss
// of authority on any of them must end only the affected sessions.
import type { Hub } from "@agentorg/hub";
import { PERSON } from "@agentorg/interfaces";
import { Refused } from "@agentorg/sdk";
import type { AgentData, RecordOfAgent } from "./data.js";
import { absent, type Executors } from "./executors.js";
import { assignmentModel } from "./models.js";

// One stream per agent on the shared placement channel. Leave capacity for
// interactive calls, including the storage calls made by starting plugins.
async function each(records: RecordOfAgent[], op: (record: RecordOfAgent) => Promise<void>) {
  const remaining = records.values();
  async function worker() {
    for (const r of remaining) await op(r).catch(() => {});
  }
  await Promise.all(Array.from({ length: Math.min(16, records.length) }, worker));
}

export function createSessions(hub: Hub, id: string, data: AgentData, executors: Executors) {
  const { state } = hub;
  const records = new Map(data.agents().map((r) => [r.agent, r]));
  const stores = new Map<
    string,
    { record: RecordOfAgent; ready: boolean; handle: ReturnType<AgentData["assign"]> }
  >();
  const queues = new Map<string, Promise<unknown>>();
  // Saved roots are for preflight only. Management confirms grants on each coordinator start.
  const confirmed = new Set<string>();
  const draining = new Set<string>();
  const failures = new Map<string, string>();
  let closing = false;

  function record(agent: string) {
    const value = records.get(agent);
    if (!value) throw new Refused("unknown", "Unknown agent.");
    return value;
  }
  function serial<T>(agent: string, op: (r: RecordOfAgent) => Promise<T>) {
    if (closing) return Promise.reject<T>(absent());
    const task = (queues.get(agent) ?? Promise.resolve()).then(() => op(record(agent)));
    const settled = task.catch(() => {});
    queues.set(agent, settled);
    void settled.then(() => {
      if (queues.get(agent) === settled) queues.delete(agent);
    });
    return task;
  }
  function fence(r: RecordOfAgent) {
    const scope = r.scope;
    if (!scope) return;
    // Revocation can itself cause synchronous disconnect notifications.
    delete r.scope;
    stores.delete(scope);
    data.revoke(r.agent);
    hub.revoke(r.agent);
    hub.revoke(scope);
    state.closeActor(PERSON, scope);
    if (records.has(r.agent)) data.save(r);
  }
  function retire(agent: string) {
    const r = records.get(agent);
    if (!r) return;
    records.delete(agent);
    confirmed.delete(agent);
    failures.delete(agent);
    fence(r);
    data.remove(agent);
  }
  for (const r of records.values()) {
    if (state.actor(r.agent).state === "closed") retire(r.agent);
    else fence(r);
  }

  function disconnected(actor: string) {
    const r = records.get(actor) ?? stores.get(actor)?.record;
    if (!r?.scope || draining.has(r.scope)) return;
    const store = r.scope;
    const runtime = executors.get(r.executor);
    fence(r);
    // The interrupted executor may still have a Cordis context. Drain that particular
    // assignment before any retry on this executor. It no longer has storage access.
    if (runtime && !closing)
      void serial(r.agent, async () => {
        if (executors.get(r.executor) === runtime)
          await runtime.run.revoke({ agent: r.agent, store });
      }).catch(() => {});
  }
  const stopWatching = state.onActorClosed((actor) => {
    if (records.has(actor)) retire(actor);
    else disconnected(actor);
  });
  const stopDisconnect = hub.onDisconnected(disconnected);

  function active(r: RecordOfAgent) {
    return (
      !!r.scope &&
      !draining.has(r.scope) &&
      stores.get(r.scope)?.ready === true &&
      hub.connected(r.scope) &&
      hub.connected(r.agent) &&
      hub.connected(r.executor)
    );
  }
  function machine(r: RecordOfAgent) {
    const m = executors.get(r.executor);
    if (!m || !active(r)) throw absent();
    return m;
  }
  async function release(r: RecordOfAgent) {
    const scope = r.scope;
    if (!scope) return;
    // An intentional drain can write its final state after closing the agent channel.
    draining.add(scope);
    try {
      const current = executors.get(r.executor);
      if (current && hub.connected(r.executor))
        await current.run.revoke({ agent: r.agent, store: scope });
    } finally {
      draining.delete(scope);
      if (r.scope === scope) fence(r);
    }
  }
  async function place(r: RecordOfAgent, executor: string) {
    if (closing) throw absent();
    if (r.executor === executor && active(r)) return;
    const { agent, executor: source } = r;
    const { runtime, model } = executors.destination(r, executor);
    const route = assignmentModel(hub, agent, source, model);
    const check = () => {
      if (
        closing ||
        records.get(agent) !== r ||
        executors.destination(r, executor).runtime !== runtime
      )
        throw absent();
      route.check();
    };
    try {
      await release(r);
      if (r.executor !== source) throw absent();
      check();
      route.transfer();
      await assign(r, executor, runtime, check);
    } finally {
      route.close();
    }
  }

  async function assign(
    r: RecordOfAgent,
    executor: string,
    runtime: ReturnType<Executors["destination"]>["runtime"],
    check: () => void,
  ) {
    const { agent } = r;
    const scope = state.createActor(PERSON, {
      name: "Agent storage",
      bindings: [{ slot: "state", provider: id, export: "state" }],
    }).actorId;
    r.scope = scope;
    try {
      data.save({ ...r, executor });
      r.executor = executor;
      failures.delete(agent);
      const session = { record: r, ready: false, handle: data.assign(agent) };
      stores.set(scope, session);
      check();
      await runtime.run.assign({
        agent,
        instructions: r.instructions,
        answers: r.answers,
        credential: hub.lease(agent),
        store: scope,
        access: hub.lease(scope),
        stopped: r.stopped,
        ...(confirmed.has(agent) && r.mounted ? { mounted: r.mounted } : {}),
      });
      check();
      if (r.scope !== scope || stores.get(scope) !== session) throw absent();
      session.ready = true;
      if (!active(r)) throw absent();
    } catch (error) {
      if (r.scope === scope) fence(r);
      throw error;
    }
  }

  async function forExecutor(executor: string, op: (r: RecordOfAgent) => Promise<void>) {
    // Recheck after earlier operations, including moves and retirement, have settled.
    const jobs = [...records.values()].filter((r) => r.executor === executor);
    await each(jobs, ({ agent }) =>
      serial(agent, async (r) => {
        if (r.executor === executor) await op(r);
      }),
    );
  }

  return {
    records,
    record,
    serial,
    release,
    place,
    active,
    machine,
    store(caller: string) {
      const store = stores.get(caller);
      if (!store) throw new Refused("forbidden", "The assignment has ended.");
      return store.handle;
    },
    async mounted(r: RecordOfAgent, mounted: NonNullable<RecordOfAgent["mounted"]>) {
      r.mounted = mounted;
      data.save(r);
      confirmed.add(r.agent);
      if (active(r)) await machine(r).run.mounted({ agent: r.agent, mounted });
      return {};
    },
    removed(r: RecordOfAgent, capability: string) {
      return (
        !r.scope &&
        confirmed.has(r.agent) &&
        !r.mounted?.some((root) => root.provider === id && root.capability === capability)
      );
    },
    async status(agent: string) {
      const r = record(agent);
      if (!active(r))
        return {
          state: "down" as const,
          detail:
            failures.get(agent) ??
            (executors.get(r.executor)
              ? "Its session is disconnected."
              : "Its executor is disconnected."),
        };
      return machine(r).run.status({ agent });
    },
    restore(executor: string) {
      const runtime = executors.get(executor);
      return forExecutor(executor, async (r) => {
        if (!runtime || runtime !== executors.get(executor)) return;
        try {
          await place(r, executor);
        } catch (error) {
          if (records.has(r.agent) && runtime === executors.get(executor))
            failures.set(
              r.agent,
              error instanceof Refused && error.code === "unavailable"
                ? error.message.slice(0, 2000)
                : "The executor could not restore this agent.",
            );
        }
      });
    },
    detach: (executor: string) => forExecutor(executor, release),
    lost(executor: string) {
      for (const r of records.values())
        if (r.executor === executor) {
          failures.delete(r.agent);
          fence(r);
        }
    },
    async close() {
      closing = true;
      await Promise.allSettled([...queues.values()]);
      await each([...records.values()], release);
      stopWatching();
      stopDisconnect();
    },
  };
}
