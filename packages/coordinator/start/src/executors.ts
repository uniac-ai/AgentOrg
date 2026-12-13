// Execution is a role. A computer providing tools may be a completely different actor.
// Remember only explicit registrations. A reconnect must still have both grants and a
// compatible model binding, and must describe the runtime and plugins again.
import type { Hub } from "@agentorg/hub";
import { agentExecution, capabilityProvider, PERSON } from "@agentorg/interfaces";
import {
  type Context,
  describeInterface,
  type ExposedSlot,
  type InterfaceMap,
  Refused,
  type Slot,
} from "@agentorg/sdk";
import type { AgentData, RecordOfAgent } from "./data.js";
import { modelOf } from "./models.js";
import { roleBindings } from "./roles.js";

type Execution = Slot<typeof agentExecution>["call"];
type Caps = Slot<typeof capabilityProvider>["call"];
type Runtime = {
  run: Execution;
  plugins: Caps;
  definition: Awaited<ReturnType<Execution["describe"]>>["creatable"];
  offers: Awaited<ReturnType<Caps["capabilities"]>>["capabilities"];
};
type Exposures = Pick<Context<InterfaceMap, InterfaceMap>, "exposed" | "onExposed">;
const exportsOfExecutor = {
  execution: describeInterface(agentExecution),
  capabilities: describeInterface(capabilityProvider),
};
const names = Object.keys(exportsOfExecutor);
export const absent = () => new Refused("not_connected", "Connect an execution provider first.");

function matches(slot: ExposedSlot, name: keyof typeof exportsOfExecutor) {
  const { id, hash } = exportsOfExecutor[name];
  return slot.provider.export === name && slot.described.id === id && slot.described.hash === hash;
}

// The grants are committed synchronously, but their slot notices cross the wire.
function waitForSlots(ctx: Exposures, executor: string, signal: AbortSignal) {
  return new Promise<Pick<Runtime, "run" | "plugins">>((resolve, reject) => {
    const check = () => {
      const slots = ctx.exposed().filter((s) => s.provider.actor === executor);
      const run = slots.find((s) => matches(s, "execution"));
      const plugins = slots.find((s) => matches(s, "capabilities"));
      if (run && plugins) {
        done();
        resolve({
          run: run.call as unknown as Execution,
          plugins: plugins.call as unknown as Caps,
        });
      }
    };
    const fail = () => {
      done();
      reject(absent());
    };
    const timer = setTimeout(fail, 5000);
    const off = ctx.onExposed(check);
    const done = () => {
      off();
      clearTimeout(timer);
      signal.removeEventListener("abort", fail);
    };
    signal.addEventListener("abort", fail, { once: true });
    check();
  });
}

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
  },
) {
  const { state } = hub;
  const known = new Set(data.executors());
  const online = new Map<string, Runtime>();
  const pending = new Map<
    string,
    {
      cancel: AbortController;
      ready: Promise<void>;
      added: Set<string>;
      published: Promise<void>;
      publish(): void;
    }
  >();
  const detaching = new Set<string>();
  let closing = false;

  const executorModel = (executor: string) => modelOf(state, executor, "executor");

  function compatible(executor: string) {
    return Object.entries(exportsOfExecutor).every(([name, expected]) => {
      const actual = state.declaration(executor, "export", name)?.iface;
      return actual?.id === expected.id && actual.hash === expected.hash;
    });
  }
  function grants(executor: string) {
    return roleBindings(state.bindings(id), id, executor, names);
  }
  function revokeRoutes(executor: string, only?: Set<string>) {
    for (const b of grants(executor).routes)
      if (!only || only.has(b.slot)) state.unexpose(PERSON, id, b.slot);
  }

  function finish(executor: string) {
    const current = pending.get(executor);
    if (!current) return;
    pending.delete(executor);
    current.cancel.abort();
    current.publish();
    // Discovery can be interrupted even after the first grant succeeded.
    if (!online.has(executor) && current.added.size) revokeRoutes(executor, current.added);
  }

  async function discover(executor: string, signal: AbortSignal, publish: () => void) {
    const { run, plugins } = await waitForSlots(ctx, executor, signal);
    if (signal.aborted) throw absent();
    const [{ creatable: definition }, { capabilities: offers }] = await Promise.all([
      run.describe({}),
      plugins.capabilities({}),
    ]);
    if (signal.aborted || closing || !hub.connected(executor) || !grants(executor).complete)
      throw absent();
    executorModel(executor);
    data.register(executor, true);
    known.add(executor);
    online.set(executor, { run, plugins, definition, offers });
    sessions.offersChanged();
    publish();
    await sessions.restore(executor);
  }

  async function ready(executor: string): Promise<boolean> {
    if (!known.has(executor)) return false;
    // Follow only an existing discovery up to publication or cancellation, never restoration.
    const starting = pending.get(executor);
    if (starting && !online.has(executor)) await starting.published;
    if (
      closing ||
      !known.has(executor) ||
      !online.has(executor) ||
      detaching.has(executor) ||
      !hub.connected(id) ||
      !hub.connected(executor) ||
      !compatible(executor) ||
      !grants(executor).complete
    )
      return false;
    try {
      return hub.connected(executorModel(executor).provider);
    } catch (error) {
      if (error instanceof Refused) return false;
      throw error;
    }
  }

  async function register(executor: string, automatic = false) {
    if (closing || detaching.has(executor) || !hub.connected(id) || !hub.connected(executor))
      throw absent();
    const existing = pending.get(executor);
    if (existing) return existing.ready;
    if (online.has(executor)) return sessions.restore(executor);
    executorModel(executor);
    // Check both exports before granting either. No registration by name alone.
    if (!compatible(executor))
      throw new Refused(
        "version_mismatch",
        "This executor does not offer the required interfaces.",
      );
    if (automatic && !grants(executor).complete) return;
    const added = new Set<string>();
    if (!automatic) {
      const { routes: before } = grants(executor);
      try {
        for (const name of names) {
          if (before.some((b) => b.export === name)) continue;
          added.add(state.expose(PERSON, { provider: executor, export: name, to: id }).slot);
        }
      } catch (error) {
        revokeRoutes(executor, added);
        throw error;
      }
    }
    const cancel = new AbortController();
    let publish = () => {};
    const published = new Promise<void>((resolve) => {
      publish = resolve;
    });
    const ready = discover(executor, cancel.signal, publish);
    pending.set(executor, { cancel, ready, added, published, publish });
    try {
      await ready;
    } finally {
      if (pending.get(executor)?.cancel === cancel) finish(executor);
    }
  }

  function lost(executor: string) {
    finish(executor);
    if (online.delete(executor)) {
      sessions.lost(executor);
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
    detaching.add(executor);
    // Persist the owner's decision before asking a possibly unreachable executor to drain.
    known.delete(executor);
    data.register(executor, false);
    finish(executor);
    try {
      await sessions.release(executor);
    } finally {
      lost(executor);
      revokeRoutes(executor);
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
    if (actor !== id) return returned(actor);
    // Placement itself just joined. An executor may have connected first.
    for (const executor of known) {
      if (state.actor(executor).state === "closed") forget(executor);
      else if (hub.connected(executor)) returned(executor);
    }
  });
  const offDisconnected = hub.onDisconnected((actor) => {
    if (actor !== id) return lost(actor);
    // Without the coordinator's own control and storage endpoint, no executor
    // can commit its work. End the leases even when the workers are still up.
    for (const executor of pending.keys()) finish(executor);
    for (const executor of online.keys()) lost(executor);
  });
  const offClosed = state.onActorClosed(forget);
  const offExposed = ctx.onExposed(() => {
    for (const executor of online.keys()) if (!grants(executor).complete) lost(executor);
  });
  const connected = () =>
    [...online].filter(([actor]) => hub.connected(actor) && !detaching.has(actor));

  return {
    register,
    ready,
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
        !grants(executor).complete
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
      for (const executor of pending.keys()) finish(executor);
    },
  };
}

export type Executors = ReturnType<typeof createExecutors>;
