import type { Hub } from "@agentorg/hub";
import { ExecutionChoice, llmSession, PERSON, providerLogin } from "@agentorg/interfaces";
import {
  type Context,
  describeInterface,
  type ExposedSlot,
  type InterfaceMap,
  Refused,
} from "@agentorg/sdk";
import type { Placement } from "./enrollment.js";

const login = describeInterface(providerLogin);
const model = describeInterface(llmSession);
const unavailable = () => new Refused("unavailable", "The selected provider is unavailable.");
type Person = Pick<Context<InterfaceMap, InterfaceMap>, "exposed" | "onExposed">;

export function isPlan(slot: ExposedSlot) {
  return slot.described.id === login.id;
}

/** Availability is a notification, never authority. Re-read the selected route on every action. */
export function catalog(hub: Hub, person: Person, placement: () => Placement | undefined) {
  const watchers = new Set<(value: unknown) => void>();
  const plans = new Map<ExposedSlot, () => void>();
  const changed = () => {
    for (const send of watchers) send({});
  };
  function subscribe(send: (payload: unknown) => void) {
    watchers.add(send);
    send({});
    return () => watchers.delete(send);
  }
  function refresh() {
    const slots = person
      .exposed()
      .filter((slot) => isPlan(slot) && slot.described.hash === login.hash);
    for (const [slot, stop] of plans) {
      if (slots.includes(slot)) continue;
      stop();
      plans.delete(slot);
    }
    for (const slot of slots) {
      if (!plans.has(slot)) plans.set(slot, slot.on("changed", changed));
    }
    changed();
  }
  const modelConnection = (actor: string) => {
    if ([...plans.keys()].some((slot) => slot.provider.actor === actor)) changed();
  };
  const affectsCatalog = (b: { consumer: string; slot: string }) =>
    b.slot === "model" || (b.slot === "creation" && b.consumer === PERSON);
  const stops = [
    person.onExposed(refresh),
    hub.onConnected(modelConnection),
    hub.onDisconnected(modelConnection),
    hub.state.onBindingAdded((b) => {
      if (affectsCatalog(b)) changed();
    }),
    hub.state.onBindingsRemoved((bindings) => {
      if (bindings.some(affectsCatalog)) changed();
    }),
  ];
  refresh();

  function route(input: unknown) {
    if (!input || typeof input !== "object" || Object.keys(input).length !== 1) throw unavailable();
    let actor: string;
    if ("choice" in input) {
      const choice = ExecutionChoice.safeParse(input.choice);
      if (!choice.success || !placement()?.current(choice.data)) throw unavailable();
      actor = choice.data.executor;
    } else if (
      "agent" in input &&
      typeof input.agent === "string" &&
      placement()?.assigned(input.agent)
    ) {
      actor = input.agent;
    } else throw unavailable();

    const { state } = hub;
    const selected = state.resolveCall(actor, "model");
    if (
      !selected ||
      selected.binding.exposed ||
      selected.binding.mismatched ||
      selected.target.iface.id !== model.id ||
      selected.target.iface.hash !== model.hash
    )
      throw unavailable();
    const provider = selected.binding.provider;
    if (!hub.connected(provider)) throw unavailable();
    const exported = state.declaration(provider, "export", "plan");
    if (!exported) return undefined;
    if (exported.iface.id !== login.id || exported.iface.hash !== login.hash) throw unavailable();
    for (const slot of plans.keys()) {
      if (slot.provider.actor !== provider || slot.provider.export !== "plan") continue;
      const grant = state.binding(PERSON, slot.slot);
      if (
        grant?.exposed &&
        !grant.mismatched &&
        grant.provider === provider &&
        grant.export === "plan"
      )
        return slot;
    }
    throw unavailable();
  }

  async function call(method: string, input: unknown) {
    if (method !== "status" && method !== "start" && method !== "logout") throw unavailable();
    const selected = route(input);
    if (!selected && method === "status") return { state: "unsupported" };
    const run = selected?.call[method];
    if (!run) throw unavailable();
    // A provider refusal, including a third party's message, must not relay any login data.
    try {
      const result = await run({});
      if (route(input) !== selected) throw unavailable();
      return providerLogin.methods[method].output.parse(result);
    } catch {
      throw unavailable();
    }
  }

  function close() {
    for (const stop of stops) stop();
    for (const stop of plans.values()) stop();
    plans.clear();
    watchers.clear();
  }
  return { changed, subscribe, call, close };
}
