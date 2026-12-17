import type { HubState } from "@agentorg/hub";
import { HUB, PERSON } from "@agentorg/interfaces";
import type { PersonSide } from "./api.js";
import { denied } from "./devices.js";
import { type Computer, fields } from "./enrollment.js";

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

/** A desktop family is managed through its native control and device entry. Its internal
 * identities, including retired children, never appear in the browser's Hub views. */
export function dashboard(
  state: HubState,
  person: PersonSide,
  computer?: () => Computer | undefined,
): PersonSide {
  const scoped = (id: unknown) => typeof id === "string" && !!state.actorRoot(id);
  function hidden(value: unknown) {
    if (!record(value)) return false;
    return [
      value.actor,
      value.actorId,
      value.provider,
      value.consumer,
      value.to,
      value.madeBy,
    ].some(scoped);
  }
  const visible = (row: unknown) => !hidden(row) && !(record(row) && hidden(row.details));
  function hubExport(slot: string) {
    const route = state.binding(PERSON, slot);
    if (scoped(route?.provider)) throw denied();
    // A Hub export can also be exposed under another slot name.
    return route?.provider === HUB ? route.export : undefined;
  }
  return {
    async call(slot, method, input) {
      if (slot === "$catalog") {
        const { agent } = fields(input, "agent");
        if (method !== "units" || typeof agent !== "string" || !agent) throw denied();
        return computer?.()?.setup?.(agent) ?? { folders: [] };
      }
      const name = hubExport(slot);
      if (!name) return person.call(slot, method, input);
      if (record(input)) {
        if (hidden(input) || (Array.isArray(input.bindings) && input.bindings.some(hidden)))
          throw denied();
        const target = input.consumer ?? input.to;
        if (
          name === "grants" &&
          typeof target === "string" &&
          typeof input.slot === "string" &&
          hidden(state.binding(target, input.slot))
        )
          throw denied();
      }
      const reply = await person.call(slot, method, input);
      if (method !== "list" || !record(reply)) return reply;
      const key = name === "audit" ? "entries" : name;
      const rows = reply[key];
      if (!Array.isArray(rows)) throw denied();
      // A filtered audit page advances by the original cursor.
      return { ...reply, [key]: rows.filter(visible) };
    },
    subscribe(slot, event, send, end) {
      if (!hubExport(slot)) return person.subscribe(slot, event, send, end);
      return person.subscribe(
        slot,
        event,
        (row) => {
          if (visible(row)) send(row);
        },
        end,
      );
    },
  };
}
