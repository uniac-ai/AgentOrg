// Local and enrolled computers use the same activation. Only the reservation
// and management links survive a foreground session. Children never do.
import type { Hub } from "@agentorg/hub";
import { agents, hubActors, PERSON, tools } from "@agentorg/interfaces";
import type { ManagerOptions } from "@agentorg/manager";
import { describeInterface, Refused } from "@agentorg/sdk";
import { checkComputer, computerGranted, computerRoles } from "./computer.js";

const actors = describeInterface(hubActors);
const owner = describeInterface(agents);
const files = describeInterface(tools);
const denied = () => new Refused("forbidden", "This computer is unavailable.");
export const localReservation = "desktop-local";

type Authority = NonNullable<ManagerOptions["computers"]>;
type Setup = Parameters<Authority["setup"]>[0];
export interface ComputerScope {
  manager: string;
  authority: Authority;
  granted(root: string): boolean;
  registration: {
    prepare(root: string): void;
    register(root: string): void;
    ready(root: string): boolean;
    setup: Setup;
  };
  retire(root: string): void;
  close(): void;
}
type Child = {
  root: string;
  agent: string;
  assignment: AbortSignal;
  lost(): void;
  slot?: string;
  phase: "pending" | "granted" | "retiring";
};

export function computerScope(
  hub: Hub,
  manager: string,
  assignment: Authority["assignment"],
  changed?: () => void,
): ComputerScope {
  const { state } = hub;
  const sessions = new Map<string, { controller: AbortController; end(): void; name: string }>();
  const children = new Map<string, Child>();
  let setup: Setup | undefined;
  let closed = false;
  const managed = () => {
    const b = state.binding(PERSON, "agents");
    return (
      !closed &&
      hub.connected(manager) &&
      b?.provider === manager &&
      b.export === "agents" &&
      b.interface === owner.id &&
      !b.exposed &&
      !b.mismatched
    );
  };
  const granted = (root: string) => {
    const b = state.binding(root, "actors");
    return (
      managed() &&
      state.actorRoot(root) === root &&
      b?.provider === manager &&
      b.export === "computerActors" &&
      b.interface === actors.id &&
      !b.exposed &&
      !b.mismatched &&
      state.declaration(root, "slot", "actors")?.iface.hash === actors.hash &&
      state.bindings(root).length === 3 &&
      computerGranted(hub, root, manager)
    );
  };
  const ready = (root: string) => sessions.has(root) && hub.connected(root) && granted(root);

  function closeChild(root: string, id: string) {
    const child = children.get(id);
    if (child?.root !== root) return;
    // A disconnected child loses dispatch immediately. Until its connector
    // ends, retain only the obligation to acknowledge Remove on that instance.
    if (child.phase === "pending" || !sessions.has(root)) children.delete(id);
    child.phase = "retiring";
    child.assignment.removeEventListener("abort", child.lost);
    if (state.isChildActor(root, id)) state.closeActor(PERSON, id);
    changed?.();
  }
  function retire(root: string) {
    const session = sessions.get(root);
    if (!session) return;
    sessions.delete(root);
    session.end();
    session.controller.abort();
    for (const [id, child] of children) if (child.root === root) closeChild(root, id);
    changed?.();
  }
  function end() {
    closed = true;
    for (const root of sessions.keys()) retire(root);
  }
  const lost = hub.onDisconnected((id) => {
    if (id === manager) return end();
    const child = children.get(id);
    if (child) closeChild(child.root, id);
    else retire(id);
  });
  const removed = state.onBindingsRemoved((bindings) => {
    for (const b of bindings) {
      if (b.consumer === PERSON && b.slot === "agents" && b.provider === manager) end();
      if (b.consumer === manager && computerRoles.some((name) => b.export === name))
        retire(b.provider);
      if (b.slot === "actors" && b.provider === manager) retire(b.consumer);
      const child = children.get(b.provider);
      if (child && child.agent === b.consumer && child.slot === b.slot)
        closeChild(child.root, b.provider);
    }
  });

  function current(root: string, id: string) {
    const child = children.get(id);
    return (
      child?.root === root &&
      child.phase !== "retiring" &&
      !child.assignment.aborted &&
      assignment(child.agent) === child.assignment &&
      ready(root) &&
      state.isChildActor(root, id)
    );
  }
  function compatible(child: string) {
    const issued = children.get(child);
    const actual = state.declaration(child, "export", "tools")?.iface;
    return (
      !!issued &&
      issued.phase !== "retiring" &&
      hub.connected(child) &&
      actual?.id === files.id &&
      actual.hash === files.hash
    );
  }
  function held(root: string, id: string, agent: string, slot: string) {
    const child = children.get(id);
    const b = state.binding(agent, slot);
    return (
      child?.agent === agent &&
      child.slot === slot &&
      current(root, id) &&
      compatible(id) &&
      b?.provider === id &&
      b.exposed === true &&
      b.export === "tools" &&
      !b.mismatched
    );
  }
  function prepare(root: string) {
    if (
      !managed() ||
      state.actorRoot(root) !== root ||
      hub.connected(root) ||
      state.slotCount(root) ||
      state.bindings(root).length
    )
      throw denied();
  }
  function register(root: string) {
    if (!managed() || sessions.has(root) || state.actorRoot(root) !== root) throw denied();
    checkComputer(hub, root, manager);
    const stop = hub.guardChildren(root, (id, caller, slot) =>
      caller === undefined
        ? current(root, id)
        : slot !== undefined &&
          children.get(id)?.phase === "granted" &&
          held(root, id, caller, slot),
    );
    try {
      if (granted(root)) {
        // A crash may have left an issued child behind. Never adopt it or
        // leave its slot in the way of a later, deliberate owner grant.
        for (const { actorId, state: status } of state.actors())
          if (status !== "closed" && state.isChildActor(root, actorId))
            state.closeActor(PERSON, actorId);
      } else {
        const slot = state.declaration(root, "slot", "actors")?.iface;
        if (
          slot?.id !== actors.id ||
          slot.hash !== actors.hash ||
          state.slotCount(root) !== 1 ||
          state.bindings(root).length
        )
          throw denied();
        const fresh = state.initializeActorExposures(
          PERSON,
          { provider: root, to: manager, exports: computerRoles },
          () => {
            state.bind(PERSON, {
              consumer: root,
              slot: "actors",
              provider: manager,
              export: "computerActors",
            });
            if (!granted(root)) throw denied();
          },
        );
        if (!fresh) throw denied();
      }
      if (!granted(root) || !hub.connected(root)) throw denied();
      const base =
        root === state.reservedActor(localReservation) ? "This Mac" : state.actor(root).name;
      const names = new Set(Array.from(sessions.values(), (s) => s.name));
      let name = base;
      for (let i = 2; names.has(name); i++) name = `${base} (${i})`;
      sessions.set(root, { name, controller: new AbortController(), end: stop });
    } catch (error) {
      stop();
      throw error;
    }
    changed?.();
  }

  const authority: Authority = {
    root: (id) => state.actorRoot(id),
    ready,
    assignment,
    setup: (read) => {
      setup = read;
    },
    providers: () =>
      Array.from(sessions).flatMap(([root, session]) =>
        ready(root) ? [{ root, name: session.name, signal: session.controller.signal }] : [],
      ),
    actor: (id) => ({ ...state.actor(id), connected: hub.connected(id) }),
    create(root, agent, name) {
      const signal = assignment(agent);
      if (!ready(root) || !signal || signal.aborted) throw denied();
      const identity = state.createChildActor(manager, root, { name });
      const lost = () => closeChild(root, identity.actorId);
      children.set(identity.actorId, { root, agent, assignment: signal, lost, phase: "pending" });
      signal.addEventListener("abort", lost, { once: true });
      return identity;
    },
    close: closeChild,
    async release(root, id, agent, remove) {
      const child = children.get(id);
      // A stale row must never address a successor using the same instance name.
      if (!child) return;
      if (child.root !== root || child.agent !== agent || child.phase === "pending" || !ready(root))
        throw denied();
      child.phase = "retiring";
      try {
        await remove();
      } finally {
        if (children.get(id) === child) closeChild(root, id);
      }
      if (children.get(id) !== child) throw denied();
      children.delete(id);
    },
    compatible,
    grant(id, to, as, save) {
      const child = children.get(id);
      if (
        !child ||
        child.agent !== to ||
        !current(child.root, id) ||
        child.slot ||
        !compatible(id) ||
        state.bindings(id).length
      )
        throw denied();
      child.slot = as;
      state.expose(manager, { provider: id, export: "tools", to, as });
      if (!held(child.root, id, to, as)) throw denied();
      save();
      child.phase = "granted";
    },
    held,
    observe(root, retire) {
      const signal = sessions.get(root)?.controller.signal;
      if (!signal) throw denied();
      signal.addEventListener("abort", retire, { once: true });
      return () => signal.removeEventListener("abort", retire);
    },
  };
  return {
    authority,
    manager,
    granted,
    registration: {
      prepare,
      register,
      ready,
      setup(agent) {
        if (!managed() || !setup) throw denied();
        return setup(agent);
      },
    },
    retire,
    close() {
      end();
      removed();
      lost();
    },
  };
}
