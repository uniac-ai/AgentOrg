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

type Handoff = {
  actor: string;
  close?(): void;
  placed?(agent: string): void;
};

type Preparation = {
  handoff: Handoff;
  caller: string;
  choice: Choice;
  model: string;
  record?: RecordOfAgent;
  assignment?: string;
};

const modelSlot = describeInterface(llmSession);
const conversation = describeInterface(chat);
const work = { capability: describeInterface(capability), tools: describeInterface(tools) };

// Only wait for this initial batch. A slow worker keeps its ordinary assignment
// and signals placement when it finishes, without holding management offline.
async function initialRestores(jobs: Promise<void>[]) {
  if (!jobs.length) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      Promise.all(jobs),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, 5000);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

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
  // A launched system keeps its manager route for fresh mounts. Local authority
  // belongs only to the exact handoff and ends with its original channel.
  let current: Handoff | undefined;
  let manager: string | undefined;
  // A queued tree belongs to one uninterrupted management route.
  let delivery = 0;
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

  function admitted(handoff: Handoff) {
    const { actor } = handoff;
    return (
      !closed &&
      current === handoff &&
      !!handoff.placed &&
      hub.connected(actor) &&
      state.isManager(actor) &&
      state.holds(actor, "grants") &&
      roleBindings(state.bindings(actor), actor, provider, ["provider"]).complete
    );
  }
  function valid(item: Pick<Preparation, "handoff" | "caller" | "choice">) {
    return admitted(item.handoff) && hub.connected(item.caller) && executors.current(item.choice);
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
    if (current && (actor === current.actor || actor === provider)) current.close?.();
    if (actor === manager) current = undefined;
    if (actor === manager || actor === provider) delivery++;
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
    for (const b of bindings) {
      const internal =
        (b.provider === HUB &&
          b.slot === b.export &&
          ["actors", "bindings", "grants"].includes(b.slot)) ||
        (b.provider === provider && b.exposed && ["provider", "capabilities"].includes(b.export));
      if (
        current?.close &&
        ((b.consumer === current.actor && internal) ||
          (b.consumer === PERSON && ["agents", "creation"].includes(b.slot)))
      )
        current.close();
      if (b.consumer === manager && b.provider === provider && b.export === "provider" && b.exposed)
        delivery++;
    }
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

  const offerOf = (handoff: Handoff, agent: string) => {
    const r = records.get(agent);
    if (!admitted(handoff) || !r || !committed.has(r) || !active(r)) return;
    const runtime = executors.get(r.executor);
    if (
      runtime?.choice &&
      executors.current(runtime.choice) &&
      runtime.definition.id === r.creatable
    )
      return { ...runtime.definition, choice: runtime.choice };
  };
  const workOwner = (handoff: Handoff, agent: string, choice: Choice) => {
    const offer = offerOf(handoff, agent);
    if (
      !offer?.capability ||
      offer.choice.executor !== choice.executor ||
      offer.choice.revision !== choice.revision
    )
      throw absent();
    return { owner: handoff.actor, own: offer.capability };
  };
  const forManager = (handoff: Handoff): PlacementAuthority => ({
    provider,
    reconcile(actor, agents) {
      const rights = (phase: "links" | "hello" | "person" | "start") => {
        if (!hub.connected(provider)) return false;
        for (const name of ["actors", "bindings", "grants"]) {
          const b = state.binding(actor, name);
          if (
            !b ||
            b.provider !== HUB ||
            b.export !== name ||
            b.exposed ||
            b.mismatched ||
            b.interface !== `hub.${name}@1`
          )
            return false;
        }
        for (const name of ["agents", "creation"]) {
          const b = state.binding(PERSON, name);
          if (!b && phase !== "start") continue;
          if (
            !b ||
            b.provider !== actor ||
            b.export !== name ||
            b.exposed ||
            b.mismatched ||
            b.interface !== `${name}@1`
          )
            throw new Error("The person's management route conflicts with an existing grant.");
        }
        return (
          phase === "links" ||
          roleBindings(state.bindings(actor), actor, provider, ["provider", "capabilities"])
            .complete
        );
      };
      if (
        actor !== handoff.actor ||
        closed ||
        current ||
        manager ||
        hub.connected(actor) ||
        !rights("links")
      )
        throw absent();

      // Before the verified manager joins, these records may reopen their chat
      // channels, but no mounted tree or self-capability can be delivered yet.
      const close = () => {
        if (current !== handoff || !handoff.close) return;
        current = undefined;
        closed = true;
        interrupt([...records.values()].filter((r) => committed.delete(r)));
      };
      handoff.close = close;
      current = handoff;
      const check = (phase: Parameters<typeof rights>[0]) => {
        const connected = phase === "person" || phase === "start";
        if (
          current !== handoff ||
          !handoff.close ||
          hub.connected(actor) !== connected ||
          !rights(phase)
        )
          throw absent();
      };
      const online = new Set<string>();
      for (const r of records.values()) {
        if (agents.get(r.agent) !== r.creatable) continue;
        committed.add(r);
        if (executors.get(r.executor)?.definition.id === r.creatable) online.add(r.executor);
      }
      const jobs: Promise<void>[] = [];
      for (const executor of online) {
        const choice = executors.get(executor)?.choice;
        const job = restore(executor);
        if (choice && executors.current(choice)) jobs.push(job);
      }
      return {
        ready: initialRestores(jobs),
        check,
        connect(placed) {
          check("start");
          delete handoff.close;
          handoff.placed = placed;
          manager = actor;
        },
        close,
      };
    },
    offer: (agent) => offerOf(handoff, agent),
    reachWork(agent, choice, holder, slot) {
      const { owner } = workOwner(handoff, agent, choice);
      const actual = state.declaration(agent, "export", "tools")?.iface;
      if (actual?.id !== work.tools.id || actual.hash !== work.tools.hash) throw absent();
      state.expose(owner, { provider: agent, export: "tools", to: holder, as: slot });
    },
    withWork(agent, choice, apply) {
      const r = records.get(agent);
      const scope = r?.scope;
      if (!r || r.agent !== agent || !scope) throw absent();
      const check = () => {
        if (records.get(agent) !== r || r.scope !== scope || r.executor !== choice.executor)
          throw absent();
        return workOwner(handoff, agent, choice);
      };
      const { owner, own } = check();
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
      const request = { handoff, caller, choice };
      if (!valid(request)) throw absent();
      const provision = randomUUID();
      const item: Preparation = {
        ...request,
        model: executors.modelOf(choice.executor).provider,
      };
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
  });
  return {
    managerFor(actor: string, credential: string): PlacementAuthority {
      if (actor === PERSON || hub.connected(actor) || !state.authenticate(actor, credential))
        throw absent();
      return forManager({ actor });
    },
    connected: () => !!manager && !closed,
    mountCheck(caller: string) {
      const admitted = delivery;
      const check = () => {
        if (
          closed ||
          !manager ||
          manager !== caller ||
          admitted !== delivery ||
          !hub.connected(manager) ||
          !hub.connected(provider) ||
          !roleBindings(state.bindings(manager), manager, provider, ["provider"]).complete
        )
          throw absent();
      };
      check();
      return check;
    },
    committed: (r: RecordOfAgent) => committed.has(r),
    placed(r: RecordOfAgent) {
      if (committed.has(r)) current?.placed?.(r.agent);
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
      current?.close?.();
      closed = true;
      current = undefined;
      offDisconnect();
      offClosed();
      offRemoved();
      for (const key of pending.keys()) cancel(key);
    },
  };
}
