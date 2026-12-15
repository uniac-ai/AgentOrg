// The manager knows what it saved. Placement owns the preparation and the exact
// first assignment, including when management never receives its allocate reply.
import { randomUUID } from "node:crypto";
import type { Hub } from "@agentorg/hub";
import { capability, chat, HUB, llmSession, PERSON, tools } from "@agentorg/interfaces";
import type { PlacementAuthority } from "@agentorg/manager";
import { describeInterface } from "@agentorg/sdk";
import type { RecordOfAgent } from "./data.js";
import { absent, type Choice, type Executors } from "./executors.js";
import { roleBindings } from "./roles.js";

type Preparation = {
  caller: string;
  choice: Choice;
  model: string;
  record?: RecordOfAgent;
  assignment?: string;
};

const modelSlot = describeInterface(llmSession);
const conversation = describeInterface(chat);
const work = { capability: describeInterface(capability), tools: describeInterface(tools) };

export function managedAgents(
  hub: Hub,
  provider: string,
  executors: Executors,
  records: Map<string, RecordOfAgent>,
  active: (record: RecordOfAgent) => boolean,
  restore: (executor: string) => Promise<void>,
  interrupt: (affected: RecordOfAgent[]) => void,
) {
  const { state } = hub;
  const committed = new WeakSet<RecordOfAgent>();
  const pending = new Map<string, Preparation>();
  let manager: string | undefined;
  let onPlaced: ((agent: string) => void) | undefined;
  let closed = false;

  function cancel(provision: string) {
    const item = pending.get(provision);
    if (!item) return;
    pending.delete(provision);
    const r = item.record;
    if (!r || records.get(r.agent) !== r) return;
    try {
      state.closeActor(PERSON, r.agent);
    } catch {
      // Even if retirement fails, a quarantined row cannot keep a live lease.
      interrupt([r]);
    }
  }

  function valid(item: Preparation) {
    return (
      !closed &&
      !!manager &&
      hub.connected(manager) &&
      hub.connected(item.caller) &&
      state.isManager(manager) &&
      state.holds(manager, "grants") &&
      executors.current(item.choice) &&
      roleBindings(state.bindings(manager), manager, provider, ["provider"]).complete
    );
  }
  function check(r: RecordOfAgent) {
    const item = [...pending.values()].find((one) => one.record === r);
    if (!item || records.get(r.agent) !== r || !valid(item) || state.binding(r.agent, "model"))
      throw absent();
    return item;
  }

  // Evict only the operation that lost authority, even with concurrent identical
  // creates. A new connection or an equivalent regrant cannot adopt an old reply.
  const disconnected = (actor: string) => {
    for (const [key, item] of pending) {
      if (
        actor === manager ||
        actor === provider ||
        actor === item.caller ||
        actor === item.choice.executor ||
        actor === item.model ||
        actor === item.record?.agent ||
        actor === item.record?.scope
      )
        cancel(key);
    }
  };
  const offDisconnect = hub.onDisconnected(disconnected);
  const offClosed = state.onActorClosed(disconnected);
  const offRemoved = state.onBindingsRemoved((bindings) => {
    for (const [key, item] of pending) {
      if (
        bindings.some(
          (b) =>
            (b.consumer === manager &&
              ((b.provider === provider && b.export === "provider") ||
                (b.provider === HUB && (b.export === "bindings" || b.export === "grants")))) ||
            (b.slot === "model" &&
              (b.consumer === item.choice.executor || b.consumer === item.record?.agent)) ||
            (b.slot === "state" && b.consumer === item.record?.scope),
        )
      )
        cancel(key);
    }
  });

  const authority: PlacementAuthority = {
    provider,
    reconcile(actor, agents, placed) {
      if (closed || manager) throw absent();
      manager = actor;
      onPlaced = placed;
      const ready = new Set<string>();
      for (const r of records.values()) {
        if (agents.get(r.agent) !== r.creatable) continue;
        committed.add(r);
        if (executors.get(r.executor)) ready.add(r.executor);
      }
      // Discovery may have finished before management loaded its records.
      for (const executor of ready) void restore(executor);
    },
    offer(agent) {
      const r = records.get(agent);
      if (!r || !committed.has(r) || !active(r)) return;
      const runtime = executors.get(r.executor);
      if (
        runtime?.choice &&
        executors.current(runtime.choice) &&
        runtime.definition.id === r.creatable
      )
        return { ...runtime.definition, choice: runtime.choice };
    },
    withWork(agent, choice, apply) {
      const r = records.get(agent);
      const scope = r?.scope;
      const owner = manager;
      if (!r || r.agent !== agent || !scope || !owner) throw absent();
      const check = () => {
        const offer = authority.offer(agent);
        if (
          closed ||
          !offer?.capability ||
          r.executor !== choice.executor ||
          offer.choice.executor !== choice.executor ||
          offer.choice.revision !== choice.revision ||
          records.get(agent) !== r ||
          r.scope !== scope ||
          !hub.connected(owner) ||
          !state.isManager(owner) ||
          !state.holds(owner, "grants") ||
          !roleBindings(state.bindings(owner), owner, provider, ["provider"]).complete
        )
          throw absent();
        return offer.capability;
      };
      const own = check();
      const names: (keyof typeof work)[] = ["capability"];
      if (own.views.some((view) => view.slot)) names.push("tools");
      state.withExposures(owner, { provider: agent, to: PERSON, exports: names }, (slots) => {
        if (slots.length !== names.length) throw absent();
        for (const [i, name] of names.entries()) {
          const slot = slots[i];
          const b = slot ? state.binding(PERSON, slot) : undefined;
          const actual = state.declaration(agent, "export", name)?.iface;
          if (
            !b?.exposed ||
            b.mismatched ||
            b.consumer !== PERSON ||
            b.provider !== agent ||
            b.export !== name ||
            b.slot !== slot ||
            actual?.id !== work[name].id ||
            actual.hash !== work[name].hash
          )
            throw absent();
        }
        check();
        return apply(slots);
      });
    },
    begin(caller, choice) {
      const provision = randomUUID();
      const item: Preparation = {
        caller,
        choice,
        model: executors.modelOf(choice.executor).provider,
      };
      if (!valid(item)) throw absent();
      pending.set(provision, item);
      return {
        provision,
        cancel: () => cancel(provision),
        commit(agent, assignment, save) {
          const r = item.record;
          if (
            !manager ||
            !r ||
            r.agent !== agent ||
            pending.get(provision) !== item ||
            item.assignment !== assignment ||
            check(r) !== item ||
            !active(r)
          )
            throw absent();
          const slot = state.declaration(agent, "slot", "model");
          const offered = state.declaration(agent, "export", "chat");
          if (
            !slot ||
            slot.dynamic ||
            slot.iface.id !== modelSlot.id ||
            slot.iface.hash !== modelSlot.hash ||
            offered?.iface.id !== conversation.id ||
            offered.iface.hash !== conversation.hash
          )
            throw absent();
          const model = executors.modelOf(r.executor);
          // No yield between checking the original lease, management's durable
          // write and activation. A crash before grants leaves them absent.
          try {
            save();
            if (pending.get(provision) !== item) throw absent();
            state.bind(PERSON, {
              consumer: agent,
              slot: "model",
              provider: model.provider,
              export: model.export,
            });
            state.expose(manager, { provider: agent, export: "chat", to: PERSON });
            if (!pending.delete(provision)) throw absent();
            committed.add(r);
          } catch (error) {
            cancel(provision);
            throw error;
          }
        },
      };
    },
  };
  return {
    authority,
    committed: (r: RecordOfAgent) => committed.has(r),
    placed(r: RecordOfAgent) {
      if (committed.has(r)) onPlaced?.(r.agent);
    },
    claim(provision: string | undefined, caller: string | undefined, choice: Choice) {
      const item = provision && pending.get(provision);
      if (
        !item ||
        item.record ||
        caller !== manager ||
        !valid(item) ||
        item.choice.executor !== choice.executor ||
        item.choice.revision !== choice.revision
      )
        throw absent();
      return (record: RecordOfAgent) => {
        if (pending.get(provision) !== item || item.record) throw absent();
        item.record = record;
      };
    },
    check,
    confirm(r: RecordOfAgent, assignment: string, caller?: string) {
      if (caller !== manager) throw absent();
      check(r).assignment = assignment;
    },
    close() {
      closed = true;
      onPlaced = undefined;
      offDisconnect();
      offClosed();
      offRemoved();
      for (const key of pending.keys()) cancel(key);
    },
  };
}
