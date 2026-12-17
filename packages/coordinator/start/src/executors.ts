// Execution is a role. A computer providing tools may be a completely different actor.
// Remember only explicit registrations. A reconnect must still have both grants and a
// compatible model binding, and must describe the runtime and plugins again.
import { randomUUID } from "node:crypto";
import type { Hub } from "@agentorg/hub";
import type { agentExecution, capabilityProvider } from "@agentorg/interfaces";
import { Refused, type Slot } from "@agentorg/sdk";
import type { AgentData, RecordOfAgent } from "./data.js";
import { absent, type ExecutorPair, type Exposures, executorSlots } from "./executor-slots.js";
import { modelOf } from "./models.js";

export { absent };

type Execution = Slot<typeof agentExecution>["call"];
type Caps = Slot<typeof capabilityProvider>["call"];
export type Choice = { executor: string; revision: string };
type Runtime = {
  pair: ExecutorPair;
  run: Execution;
  plugins: Caps;
  definition: Awaited<ReturnType<Execution["describe"]>>["creatable"];
  offers: Awaited<ReturnType<Caps["capabilities"]>>["capabilities"];
  choice?: Choice;
  waitingForModel?: Map<string, () => void>;
};

export function createExecutors(
  hub: Hub,
  id: string,
  data: AgentData,
  ctx: Exposures,
  sessions: {
    restore(executor: string): Promise<void>;
    release(executor: string): Promise<void>;
    lost(executor: string): void;
    offersChanged(): void;
    catalogChanged?(): void;
  },
) {
  const { state } = hub;
  const slots = executorSlots(state, id, ctx);
  const known = new Set(data.executors());
  const online = new Map<string, Runtime>();
  const pending = new Map<
    string,
    {
      cancel: AbortController;
      ready: Promise<void>;
      pair: ExecutorPair;
      published: Promise<void>;
    }
  >();
  const detaching = new Set<string>();
  let closing = false;

  const executorModel = (executor: string) => modelOf(state, executor, "executor");

  // A published runtime can keep serving existing agents while its own model
  // route is down. Creation requires that route, independently of account sign-in.
  function eligible(executor: string, runtime: Runtime) {
    if (
      closing ||
      !known.has(executor) ||
      detaching.has(executor) ||
      !hub.connected(id) ||
      !hub.connected(executor) ||
      !runtime.pair.current() ||
      !slots.compatible(executor)
    )
      return false;
    try {
      return hub.connected(executorModel(executor).provider);
    } catch (error) {
      if (error instanceof Refused) return false;
      throw error;
    }
  }

  function publish(executor: string, renew = false) {
    const runtime = online.get(executor);
    if (!runtime) return;
    const available = eligible(executor, runtime);
    if (!!runtime.choice === available && !(available && renew)) return;
    if (available) runtime.choice = { executor, revision: randomUUID() };
    else delete runtime.choice;
    sessions.catalogChanged?.();
  }

  function modelConnection(actor: string) {
    for (const [executor, runtime] of online) {
      if (state.resolveCall(executor, "model")?.binding.provider !== actor) continue;
      publish(executor);
      const waiting = runtime.waitingForModel;
      if (!waiting || !runtime.choice || !current(runtime.choice)) continue;
      delete runtime.waitingForModel;
      for (const placed of waiting.values()) placed();
    }
  }

  function current({ executor, revision }: Choice) {
    const runtime = online.get(executor);
    return !!runtime?.choice && runtime.choice.revision === revision && eligible(executor, runtime);
  }

  function finish(executor: string) {
    const current = pending.get(executor);
    if (!current) return;
    pending.delete(executor);
    current.cancel.abort();
    if (!online.has(executor)) current.pair.rollback();
  }

  async function discover(
    executor: string,
    pair: ExecutorPair,
    signal: AbortSignal,
    localAccount?: () => string,
  ) {
    const { execution, capabilities } = await pair.wait(signal);
    const run = execution.call as unknown as Execution;
    const plugins = capabilities.call as unknown as Caps;
    if (signal.aborted || !pair.current()) throw absent();
    const [{ creatable: definition }, { capabilities: offers }] = await Promise.all([
      run.describe({}),
      plugins.capabilities({}),
    ]);
    if (
      signal.aborted ||
      closing ||
      !hub.connected(executor) ||
      !pair.current() ||
      !slots.compatible(executor)
    )
      throw absent();
    executorModel(executor);
    if (localAccount) data.register(executor, true, localAccount());
    else data.register(executor, true);
    known.add(executor);
    online.set(executor, { pair, run, plugins, definition, offers });
    publish(executor);
    sessions.offersChanged();
  }

  async function ready(executor: string): Promise<boolean> {
    if (!known.has(executor)) return false;
    // Follow only an existing discovery up to publication or cancellation, never restoration.
    const starting = pending.get(executor);
    if (starting && !online.has(executor)) {
      try {
        await starting.published;
      } catch {
        return false;
      }
    }
    const choice = online.get(executor)?.choice;
    return !!choice && current(choice);
  }

  async function register(executor: string, automatic = false, localAccount?: () => string) {
    if (closing || detaching.has(executor) || !hub.connected(id) || !hub.connected(executor))
      throw absent();
    if (localAccount && (!automatic || known.has(executor) || pending.has(executor)))
      throw absent();
    const existing = pending.get(executor);
    if (existing?.pair.current()) return existing.ready;
    const runtime = online.get(executor);
    if (runtime?.pair.current()) return sessions.restore(executor);
    if (existing || runtime) lost(executor);
    executorModel(executor);
    // Check both exports before granting either. No registration by name alone.
    if (!slots.compatible(executor))
      throw new Refused(
        "version_mismatch",
        "This executor does not offer the required interfaces.",
      );
    const pair = slots.select(executor, automatic);
    if (!pair) return;
    const cancel = new AbortController();
    const { signal } = cancel;
    const published = Promise.race([
      discover(executor, pair, signal, localAccount),
      new Promise<never>((_, reject) =>
        signal.addEventListener("abort", () => reject(absent()), { once: true }),
      ),
    ]);
    const ready = published.then(() => {
      if (signal.aborted) throw absent();
      return sessions.restore(executor);
    });
    pending.set(executor, { cancel, ready, pair, published });
    try {
      await ready;
    } finally {
      if (pending.get(executor)?.cancel === cancel) finish(executor);
    }
  }

  function lost(executor: string) {
    finish(executor);
    const offered = online.get(executor)?.choice;
    if (online.delete(executor)) {
      sessions.lost(executor);
      if (offered) sessions.catalogChanged?.();
      sessions.offersChanged();
    }
  }
  function forget(executor: string) {
    if (!known.delete(executor)) return;
    data.register(executor, false);
    lost(executor);
  }
  async function detach(executor: string) {
    if (detaching.has(executor))
      throw new Refused("state", "This executor is already disconnecting.");
    // A failed save must leave the executor available for another detach attempt.
    data.register(executor, false);
    detaching.add(executor);
    known.delete(executor);
    finish(executor);
    publish(executor);
    try {
      await sessions.release(executor);
    } finally {
      lost(executor);
      slots.revoke(executor);
      detaching.delete(executor);
    }
  }

  function returned(executor: string) {
    if (known.has(executor) && !closing && !detaching.has(executor))
      void register(executor, true).catch(() => {
        // Leave the saved agents down. An explicit registration can retry discovery.
      });
  }
  const offConnected = hub.onConnected((actor) => {
    modelConnection(actor);
    if (actor !== id) return returned(actor);
    // Placement itself just joined. An executor may have connected first.
    for (const executor of known) {
      if (state.actor(executor).state === "closed") forget(executor);
      else if (hub.connected(executor)) returned(executor);
    }
  });
  const offDisconnected = hub.onDisconnected((actor) => {
    modelConnection(actor);
    if (actor !== id) return lost(actor);
    // Without the coordinator's own control and storage endpoint, no executor
    // can commit its work. End the leases even when the workers are still up.
    for (const executor of pending.keys()) finish(executor);
    for (const executor of online.keys()) lost(executor);
    slots.reset();
  });
  const offClosed = state.onActorClosed(forget);
  const offAdded = state.onBindingAdded((b) => {
    if (b.slot === "model") publish(b.consumer);
  });
  const offRemoved = state.onBindingsRemoved((bindings) => {
    if (!hub.connected(id)) return;
    for (const b of bindings) {
      if (b.slot === "model") {
        online.get(b.consumer)?.waitingForModel?.clear();
        publish(b.consumer, true);
      }
      if (!slots.retire(b)) continue;
      const pair = pending.get(b.provider)?.pair ?? online.get(b.provider)?.pair;
      if (pair?.removed(b)) lost(b.provider);
    }
  });
  const offExposed = ctx.onExposed(() => {
    slots.changed();
    for (const [executor, attempt] of pending) if (!attempt.pair.current()) lost(executor);
    for (const [executor, runtime] of online) if (!runtime.pair.current()) lost(executor);
  });
  const connected = () =>
    [...online].filter(([actor]) => hub.connected(actor) && !detaching.has(actor));

  return {
    register,
    ready,
    current,
    catalog: () =>
      [...online.values()].flatMap(({ definition, choice }) =>
        choice && current(choice) ? [{ ...definition, choice }] : [],
      ),
    detach,
    connected,
    modelOf: executorModel,
    get: (executor: string) => online.get(executor),
    list: () =>
      data.executors().map((executor) => ({
        executor,
        connected: online.has(executor) && !detaching.has(executor) && hub.connected(executor),
      })),
    destination(r: RecordOfAgent, executor: string) {
      const runtime = online.get(executor);
      if (
        !runtime ||
        detaching.has(executor) ||
        !hub.connected(executor) ||
        !runtime.pair.current()
      )
        throw absent();
      if (runtime.definition.id !== r.creatable)
        throw new Refused("unavailable", "This executor lacks the agent's runtime.");
      const offered = new Set(runtime.offers.map((o) => o.id));
      const missing = r.mounted?.find(
        (root) => root.provider === id && !offered.has(root.capability),
      );
      if (missing)
        throw new Refused(
          "unavailable",
          `This executor lacks the mounted plugin ${missing.capability}.`,
        );
      const model = executorModel(executor);
      if (r.executor !== executor && !hub.connected(model.provider))
        throw new Refused("unavailable", "The destination's model is disconnected.");
      return { runtime, model };
    },
    close() {
      closing = true;
      offConnected();
      offDisconnected();
      offClosed();
      offExposed();
      offAdded();
      offRemoved();
      for (const executor of pending.keys()) finish(executor);
      slots.reset();
    },
  };
}

export type Executors = ReturnType<typeof createExecutors>;
