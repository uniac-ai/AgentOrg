// The coordinator owns the agent across assignments. One assignment consists of the
// executor's control channel, the agent's channel and a fresh storage channel. A loss
// of authority on any of them must end only the affected sessions.
import { randomUUID } from "node:crypto";
import type { Hub } from "@agentorg/hub";
import { kv, PERSON } from "@agentorg/interfaces";
import { describeInterface, Refused } from "@agentorg/sdk";
import type { AgentData, RecordOfAgent } from "./data.js";
import { absent, type Choice, type Executors } from "./executors.js";
import { managedAgents } from "./managed.js";
import { assignmentModel } from "./models.js";

const storage = describeInterface(kv);
const disconnectedSession = "Its session is disconnected.";
type Runtime = ReturnType<Executors["destination"]>["runtime"];

// One stream per agent on the shared placement channel. Leave capacity for
// interactive calls, including the storage calls made by starting plugins.
async function each(records: RecordOfAgent[], op: (record: RecordOfAgent) => Promise<void>) {
  const remaining = records.values();
  async function worker() {
    for (const r of remaining) await op(r).catch(() => {});
  }
  await Promise.all(Array.from({ length: Math.min(16, records.length) }, worker));
}

export function createSessions(
  hub: Hub,
  id: string,
  data: AgentData,
  executors: Executors,
  managed = false,
) {
  const { state } = hub;
  const records = new Map(data.agents().map((r) => [r.agent, r]));
  const stores = new Map<
    string,
    {
      record: RecordOfAgent;
      runtime: Runtime;
      ready: boolean;
      lifetime?: AbortController;
      handle: ReturnType<AgentData["assign"]>;
    }
  >();
  const queues = new Map<string, Promise<unknown>>();
  // Saved roots are for preflight only. Management confirms grants on each coordinator start.
  const confirmed = new Set<string>();
  // A setup confirmation is valid only for this agent's uninterrupted first assignment.
  const initial = new WeakMap<RecordOfAgent, { choice: Choice; assignment: string }>();
  const drains = new Map<string, () => Promise<void>>();
  const failures = new Map<string, string>();
  let closing = false;

  function record(agent: string) {
    const value = records.get(agent);
    if (!value || !committed(value)) throw new Refused("unknown", "Unknown agent.");
    return value;
  }
  function enqueue<T>(agent: string, op: () => Promise<T>) {
    const task = (queues.get(agent) ?? Promise.resolve()).then(op);
    const settled = task.catch(() => {});
    queues.set(agent, settled);
    void settled.then(() => {
      if (queues.get(agent) === settled) queues.delete(agent);
    });
    return task;
  }
  function serial<T>(agent: string, op: (r: RecordOfAgent) => Promise<T>) {
    if (closing || (access && !access.connected())) return Promise.reject<T>(absent());
    return enqueue(agent, () => op(record(agent)));
  }
  function cancelNotice(scope: string) {
    stores.get(scope)?.runtime.waitingForModel?.delete(scope);
  }
  function revoke(r: RecordOfAgent) {
    const scope = r.scope;
    if (!scope) return;
    // Revocation can itself cause synchronous disconnect notifications.
    delete r.scope;
    initial.delete(r);
    cancelNotice(scope);
    stores.get(scope)?.lifetime?.abort();
    stores.delete(scope);
    data.revoke(r.agent);
    hub.revoke(r.agent);
    hub.revoke(scope);
    return scope;
  }
  function persistEnd(r: RecordOfAgent, scope: string) {
    state.closeActor(PERSON, scope);
    if (records.get(r.agent) === r) data.save(r);
  }
  function fence(r: RecordOfAgent) {
    const scope = revoke(r);
    if (scope) persistEnd(r, scope);
  }
  function retire(agent: string) {
    const r = records.get(agent);
    if (!r) return;
    records.delete(agent);
    confirmed.delete(agent);
    failures.delete(agent);
    queueDrain(r);
    fence(r);
    data.remove(agent);
  }
  for (const r of records.values()) {
    if (state.actor(r.agent).state === "closed") retire(r.agent);
    else fence(r);
  }
  const access = managed
    ? managedAgents(hub, id, executors, records, active, restore, interrupt)
    : undefined;
  const committed = (r: RecordOfAgent) => !access || access.committed(r);

  // Capture the runtime and scope at loss. A retry already in the queue must run
  // this same drain first. A later queued copy cannot touch its successor.
  function drain(r: RecordOfAgent, scope = r.scope, runtime = executors.get(r.executor)) {
    const { agent, executor } = r;
    const prior = drains.get(agent);
    if (prior || !scope) return prior;
    const stop = async () => {
      if (drains.get(agent) !== stop) return;
      try {
        if (runtime && executors.get(executor) === runtime && hub.connected(executor))
          await runtime.run.revoke({ agent, store: scope });
      } finally {
        if (drains.get(agent) === stop) drains.delete(agent);
        if (r.scope === scope) fence(r);
      }
    };
    drains.set(agent, stop);
    stores.get(scope)?.lifetime?.abort();
    return stop;
  }
  async function release(r: RecordOfAgent) {
    await drain(r)?.();
  }
  // An executor may already have started the engine when admission or a start
  // commit fails. Finish its scoped drain even if saving the fence also fails.
  async function discard(
    r: RecordOfAgent,
    scope: string,
    error: unknown,
    runtime?: Runtime,
  ): Promise<never> {
    const stop = runtime && drain(r, scope, runtime);
    try {
      if (r.scope === scope) fence(r);
    } catch {
      // Keep the original failure.
    }
    await stop?.().catch(() => {});
    throw error;
  }
  function queueDrain(r: RecordOfAgent) {
    // An assignment still waiting for its reply drains within its own queue entry.
    const ready = r.scope && stores.get(r.scope)?.ready;
    const stop = ready && !drains.has(r.agent) ? drain(r) : undefined;
    // A permanent closure can retire the record before this job runs.
    if (stop && !closing) void enqueue(r.agent, stop).catch(() => {});
  }
  function interrupt(affected: RecordOfAgent[]) {
    // No cleanup write may prevent another lease ending or its drain being queued.
    const ended: { r: RecordOfAgent; scope: string }[] = [];
    for (const r of affected) {
      if (executors.get(r.executor)) queueDrain(r);
      const scope = revoke(r);
      if (scope) ended.push({ r, scope });
    }
    for (const { r, scope } of ended) {
      try {
        persistEnd(r, scope);
      } catch {
        if (records.get(r.agent) === r) failures.set(r.agent, disconnectedSession);
      }
    }
  }
  function current(scope: string) {
    const session = stores.get(scope);
    const r = session?.record;
    if (r?.scope === scope && records.get(r.agent) === r) return session;
  }
  function authorized(scope: string) {
    const session = current(scope);
    if (!session) return;
    const route = state.resolveCall(scope, "state");
    if (
      route &&
      !route.binding.exposed &&
      !route.binding.mismatched &&
      route.binding.provider === id &&
      route.binding.export === "state" &&
      route.target.iface.id === storage.id &&
      route.target.iface.hash === storage.hash
    )
      return session;
  }
  function disconnected(actor: string) {
    const r = records.get(actor) ?? current(actor)?.record;
    // A planned drain can still write after the agent channel closes.
    if (r?.scope && !drains.has(r.agent)) interrupt([r]);
  }
  const stopRemoved = state.onBindingsRemoved((bindings) => {
    const affected: RecordOfAgent[] = [];
    for (const b of bindings) {
      if (b.slot === "model") {
        const r = records.get(b.consumer);
        if (r) initial.delete(r);
        if (r?.scope) cancelNotice(r.scope);
      }
      if (b.slot !== "state" || b.provider !== id || b.export !== "state" || b.exposed) continue;
      const session = current(b.consumer);
      // Withdrawal ends even a planned drain's access, including an immediate regrant.
      if (session) affected.push(session.record);
    }
    interrupt(affected);
  });
  // A hello can retain a binding whose declaration has become incompatible.
  const stopConnected = hub.onConnected((actor) => {
    const session = current(actor);
    if (session && !authorized(actor)) interrupt([session.record]);
  });
  const stopWatching = state.onActorClosed((actor) => {
    if (records.has(actor)) retire(actor);
    else disconnected(actor);
  });
  const stopDisconnect = hub.onDisconnected(disconnected);

  function active(r: RecordOfAgent) {
    return (
      !!r.scope &&
      !drains.has(r.agent) &&
      authorized(r.scope)?.ready === true &&
      hub.connected(r.scope) &&
      hub.connected(r.agent) &&
      hub.connected(r.executor)
    );
  }
  function saveIntent(
    r: RecordOfAgent,
    intent: Partial<Pick<RecordOfAgent, "stopped" | "mounted">>,
  ) {
    data.save({ ...r, ...intent });
    Object.assign(r, intent);
  }
  // Only the assignment that took the request can answer it. Keep a successful
  // start's durable write in the same turn as the final check.
  async function control<T>(
    r: RecordOfAgent,
    call: (runtime: Runtime) => Promise<T>,
    commit?: () => void,
  ) {
    const { agent, executor, scope } = r;
    const runtime = executors.get(executor);
    if (!runtime || !scope) throw absent();
    const check = () => {
      if (
        record(agent) !== r ||
        r.executor !== executor ||
        r.scope !== scope ||
        executors.get(executor) !== runtime ||
        !active(r)
      )
        throw absent();
    };
    check();
    const result = await call(runtime);
    check();
    try {
      commit?.();
    } catch (error) {
      return discard(r, scope, error, runtime);
    }
    return result;
  }
  async function place(r: RecordOfAgent, executor: string, admission?: () => void) {
    if (closing || !committed(r)) throw absent();
    if (r.executor === executor && active(r)) return;
    const { agent, executor: source } = r;
    const { runtime, model } = executors.destination(r, executor);
    const route = assignmentModel(hub, agent, source, model);
    const check = () => {
      admission?.();
      if (
        closing ||
        !committed(r) ||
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

  function admit(r: RecordOfAgent, choice: Choice) {
    const { agent } = r;
    const assignment = randomUUID();
    initial.set(r, { choice, assignment });
    const check = () => {
      if (
        closing ||
        records.get(agent) !== r ||
        initial.get(r)?.assignment !== assignment ||
        !executors.current(choice)
      )
        throw absent();
      access?.check(r);
    };
    return enqueue(agent, async () => {
      try {
        check();
        if (access) {
          // Preparation opens only the two setup channels. The agent's model
          // slot stays empty and the first mounted tree is withheld until save.
          const { runtime } = executors.destination(r, choice.executor);
          await assign(r, choice.executor, runtime, check);
        } else await place(r, choice.executor, check);
        check();
        if (!active(r)) throw absent();
        return assignment;
      } catch (error) {
        // Close before a queued restore can revive a failed provisional agent.
        if (records.get(agent) === r) state.closeActor(PERSON, agent);
        throw error;
      }
    });
  }

  async function assign(r: RecordOfAgent, executor: string, runtime: Runtime, check: () => void) {
    const { agent } = r;
    const scope = state.createActor(PERSON, {
      name: "Agent storage",
      bindings: [{ slot: "state", provider: id, export: "state" }],
    }).actorId;
    r.scope = scope;
    let sent = false;
    try {
      data.save({ ...r, executor });
      r.executor = executor;
      failures.delete(agent);
      const session = { record: r, runtime, ready: false, handle: data.assign(agent) };
      stores.set(scope, session);
      check();
      if (authorized(scope) !== session) throw absent();
      const assignment = {
        agent,
        instructions: r.instructions,
        answers: r.answers,
        credential: hub.lease(agent),
        store: scope,
        access: hub.lease(scope),
        stopped: r.stopped,
        ...(confirmed.has(agent) && r.mounted ? { mounted: r.mounted } : {}),
      };
      sent = true;
      await runtime.run.assign(assignment);
      check();
      if (authorized(scope) !== session) throw absent();
      session.ready = true;
      if (!active(r)) throw absent();
    } catch (error) {
      return discard(r, scope, error, sent ? runtime : undefined);
    }
    if (!access?.committed(r)) return;
    if (runtime.choice) return access.placed(r);
    // A same-executor restore can finish before its model connects. Defer just
    // this scope's placement notice until the original route becomes eligible.
    const model = state.resolveCall(executor, "model")?.binding.provider;
    if (!model || hub.connected(model)) return;
    runtime.waitingForModel ??= new Map();
    runtime.waitingForModel.set(scope, () => {
      if (!closing && current(scope)?.runtime === runtime && active(r)) access.placed(r);
    });
  }

  async function forExecutor(executor: string, op: (r: RecordOfAgent) => Promise<void>) {
    // Recheck after earlier operations, including moves and retirement, have settled.
    const jobs = [...records.values()].filter((r) => r.executor === executor && committed(r));
    await each(jobs, (r) =>
      enqueue(r.agent, async () => {
        if (!closing && records.get(r.agent) === r && committed(r) && r.executor === executor)
          await op(r);
      }),
    );
  }

  function restore(executor: string) {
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
  }

  async function mounted(
    r: RecordOfAgent,
    tree: NonNullable<RecordOfAgent["mounted"]>,
    check?: () => void,
  ) {
    if (access && !check) throw absent();
    check?.();
    saveIntent(r, { mounted: tree });
    confirmed.add(r.agent);
    if (active(r)) return control(r, (m) => m.run.mounted({ agent: r.agent, mounted: tree }));
    return {};
  }

  return {
    records,
    managerFor(actor: string, credential: string) {
      if (!access) throw absent();
      return access.managerFor(actor, credential);
    },
    claim(provision: string | undefined, caller: string | undefined, choice: Choice) {
      if (!access && provision !== undefined) throw absent();
      return access?.claim(provision, caller, choice);
    },
    assigned(agent: string) {
      const r = records.get(agent);
      return !!r && committed(r) && (!access || access.connected());
    },
    // A durable placement can outlive its execution. A live child cannot.
    assignment(agent: string): AbortSignal | undefined {
      const r = records.get(agent);
      if (!r?.scope || closing || !committed(r) || (access && !access.connected()) || !active(r))
        return;
      const session = current(r.scope);
      if (!session) return;
      session.lifetime ??= new AbortController();
      return session.lifetime.signal;
    },
    // Called during both agent and store hello, before assign can reply.
    leaseExecutor(actor: string) {
      const r = records.get(actor) ?? current(actor)?.record;
      if (!r?.scope || closing || drains.has(r.agent)) return;
      const session = authorized(r.scope);
      if (
        !session ||
        session.record !== r ||
        executors.get(r.executor) !== session.runtime ||
        !hub.connected(r.executor) ||
        !session.runtime.pair.current()
      )
        return;
      if (!committed(r)) {
        try {
          access?.check(r);
        } catch {
          return;
        }
      }
      return r.executor;
    },
    record,
    serial,
    release,
    place,
    admit,
    confirm(agent: string, choice: Choice, assignment: string, caller?: string) {
      const r = records.get(agent);
      if (!r) throw absent();
      const first = initial.get(r);
      if (
        !first ||
        first.assignment !== assignment ||
        first.choice.revision !== choice.revision ||
        r.executor !== choice.executor ||
        !executors.current(choice) ||
        !active(r)
      )
        throw absent();
      access?.confirm(r, assignment, caller);
      initial.delete(r);
    },
    active,
    control,
    store(caller: string, write = true) {
      const store = authorized(caller);
      if (!store || (write && !committed(store.record)))
        throw new Refused("forbidden", "The assignment has ended.");
      return store.handle;
    },
    async start(r: RecordOfAgent) {
      if (!active(r)) await place(r, r.executor);
      if (!r.stopped) return {};
      return control(
        r,
        (m) => m.run.start({ agent: r.agent }),
        () => saveIntent(r, { stopped: false }),
      );
    },
    async stop(r: RecordOfAgent) {
      saveIntent(r, { stopped: true });
      if (active(r)) return control(r, (m) => m.run.stop({ agent: r.agent }));
      if (executors.get(r.executor)) await place(r, r.executor);
      return {};
    },
    mounted,
    async deliver(agent: string, tree: NonNullable<RecordOfAgent["mounted"]>, caller: string) {
      if (!access) return serial(agent, (r) => mounted(r, tree));
      const check = access.mountCheck(caller);
      const admitted = record(agent);
      const { scope, executor } = admitted;
      return serial(agent, (r) => {
        if (r !== admitted || r.executor !== executor || (scope && r.scope !== scope))
          throw absent();
        return mounted(r, tree, check);
      });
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
            (executors.get(r.executor) ? disconnectedSession : "Its executor is disconnected."),
        };
      return control(r, (m) => m.run.status({ agent }));
    },
    restore,
    detach: (executor: string) => forExecutor(executor, release),
    lost(executor: string) {
      const affected = [...records.values()].filter((r) => r.executor === executor);
      for (const r of affected) failures.delete(r.agent);
      interrupt(affected);
    },
    async close() {
      closing = true;
      access?.close();
      await Promise.allSettled([...queues.values()]);
      await each([...records.values()], release);
      // Retirements during shutdown can leave a drain without a live record.
      await Promise.allSettled([...drains.values()].map((stop) => stop()));
      stopRemoved();
      stopConnected();
      stopWatching();
      stopDisconnect();
    },
  };
}
