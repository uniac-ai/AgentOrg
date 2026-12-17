// A committed exposure and its SDK handle have separate lifetimes. Pin one
// selection for discovery and use it until either half of that selection ends.
import type { BindingRecord, HubState } from "@agentorg/hub";
import { agentExecution, capabilityProvider, PERSON } from "@agentorg/interfaces";
import {
  type Context,
  describeInterface,
  type ExposedSlot,
  type InterfaceMap,
  Refused,
} from "@agentorg/sdk";
import { roleBindings } from "./roles.js";

export type Exposures = Pick<Context<InterfaceMap, InterfaceMap>, "exposed" | "onExposed">;
const expected = {
  execution: describeInterface(agentExecution),
  capabilities: describeInterface(capabilityProvider),
};
const names = ["execution", "capabilities"] as const;
type Role = keyof typeof expected;
type Handles = Record<Role, ExposedSlot>;
type Retirement = { count: number; visible?: ExposedSlot; leaving?: ExposedSlot };
const sameSlot = (a: BindingRecord, b: BindingRecord) => a.slot === b.slot && a.export === b.export;
const matches = (s: ExposedSlot, b: BindingRecord) =>
  s.slot === b.slot && s.provider.actor === b.provider && s.provider.export === b.export;
export const absent = () => new Refused("not_connected", "Connect an execution provider first.");

export function executorSlots(state: HubState, id: string, ctx: Exposures) {
  // Removal commits ahead of ordered SDK notices. Even a handle that hasn't
  // arrived yet must appear and disappear before its slot can be used again.
  const retiring = new Map<string, Retirement>();

  function finishRemoval(entry: Retirement, old: ExposedSlot) {
    if (retiring.get(old.slot) !== entry || entry.leaving !== old) return;
    entry.leaving = undefined;
    const next = entry.visible;
    if (
      next &&
      next.provider.actor === old.provider.actor &&
      next.provider.export === old.provider.export &&
      next.described.id === old.described.id &&
      next.described.hash !== old.described.hash
    )
      return;
    if (--entry.count === 0) retiring.delete(old.slot);
  }

  const grants = (provider: string) => roleBindings(state.bindings(id), id, provider, names);
  function compatible(provider: string) {
    return names.every((name) => {
      const actual = state.declaration(provider, "export", name)?.iface;
      const { id, hash } = expected[name];
      return actual?.id === id && actual.hash === hash;
    });
  }

  function select(provider: string, automatic: boolean) {
    const before = grants(provider);
    if (!before.complete) {
      if (automatic) return;
      state.exposePair(PERSON, { provider, to: id, exports: names });
    }
    const routes = before.complete ? before.routes : grants(provider).routes;
    function handle(binding: BindingRecord) {
      const { id, hash } = expected[binding.export as Role];
      return ctx
        .exposed()
        .find(
          (s) =>
            matches(s, binding) &&
            s.described.id === id &&
            s.described.hash === hash &&
            !retiring.has(s.slot),
        );
    }
    function endpoint(name: Role) {
      const choices = routes.filter((b) => b.export === name && !b.mismatched);
      const binding = choices.find(handle) ?? choices[0];
      if (!binding) throw absent();
      const added = !before.routes.some((b) => b.export === name);
      return { binding, added, selected: handle(binding) };
    }
    const execution = endpoint("execution");
    const capabilities = endpoint("capabilities");
    const pair = [execution, capabilities];

    function current() {
      const { routes } = grants(provider);
      return pair.every(
        ({ binding, selected }) =>
          routes.some((b) => sameSlot(b, binding) && !b.mismatched) &&
          (!selected || handle(binding) === selected),
      );
    }

    function wait(signal: AbortSignal) {
      return new Promise<Handles>((resolve, reject) => {
        const check = () => {
          if (!current()) return fail();
          execution.selected ??= handle(execution.binding);
          capabilities.selected ??= handle(capabilities.binding);
          if (execution.selected && capabilities.selected) {
            done();
            resolve({ execution: execution.selected, capabilities: capabilities.selected });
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

    return {
      wait,
      current,
      removed(binding: BindingRecord) {
        const lost = pair.find((p) => sameSlot(p.binding, binding));
        if (!lost) return false;
        lost.added = false;
        return true;
      },
      rollback() {
        for (const { binding, added } of pair)
          if (added && grants(provider).routes.some((b) => sameSlot(b, binding)))
            state.unexpose(PERSON, id, binding.slot);
      },
    };
  }

  return {
    compatible,
    select,
    revoke(provider: string) {
      for (const b of grants(provider).routes) state.unexpose(PERSON, id, b.slot);
    },
    retire(b: BindingRecord) {
      // A previous, unrelated export on this slot has its own removal notice.
      if (b.consumer !== id || !b.exposed) return false;
      const prior = retiring.get(b.slot);
      if (prior) prior.count++;
      else
        retiring.set(b.slot, { count: 1, visible: ctx.exposed().find((s) => s.slot === b.slot) });
      return true;
    },
    changed() {
      if (!retiring.size) return;
      const visible = new Map(ctx.exposed().map((s) => [s.slot, s]));
      for (const [slot, entry] of retiring) {
        const old = entry.visible;
        entry.visible = visible.get(slot);
        if (old && !entry.visible) {
          // One retained schema update removes and replaces a handle inline.
          // Separate slot headers run in ordered promise jobs in the SDK client.
          entry.leaving = old;
          queueMicrotask(() => finishRemoval(entry, old));
        } else if (entry.visible && entry.leaving) finishRemoval(entry, entry.leaving);
      }
    },
    reset: () => retiring.clear(),
  };
}

export type ExecutorPair = NonNullable<ReturnType<ReturnType<typeof executorSlots>["select"]>>;
