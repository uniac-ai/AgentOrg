import { PERSON, type ProviderLoginState, type providerLogin } from "@agentorg/interfaces";
import { type Context, type Interface, Refused } from "@agentorg/sdk";
import type { z } from "zod";
import { type Account, PENDING_FOR } from "./account.js";
import type { Browser } from "./browser.js";

type State = z.output<typeof ProviderLoginState>;
type Plan = Context<Record<never, Interface>, { plan: typeof providerLogin }>["exports"]["plan"];
const unavailable = () => new Refused("unavailable", "ChatGPT sign-in is unavailable. Try again.");
const conflict = () => new Refused("state", "The sign-in operation has changed.");

export function servePlan(plan: Plan, account: Account, browser: Browser) {
  let pending: { attempt: string; controller: AbortController; saving: boolean } | undefined;
  let changing = false;
  let failed = false;
  let stopped = false;

  function owner(caller: string) {
    if (caller !== PERSON) throw new Refused("forbidden", "Only the owner can manage sign-in.");
    if (stopped) throw unavailable();
  }
  function publish(state: State) {
    if (stopped) return;
    failed = state === "failed";
    plan.emit("changed", { state }, { to: PERSON });
  }
  function retire() {
    const active = pending;
    pending = undefined;
    active?.controller.abort();
    account.cancel();
  }
  // Keep any later start behind the state restored by cancel or published by logout.
  async function change<T>(run: () => Promise<T>) {
    changing = true;
    try {
      const result = await run();
      publish((await account.status()).state);
      return result;
    } catch {
      publish("failed");
      throw unavailable();
    } finally {
      changing = false;
    }
  }

  plan.implement({
    async status(_, { caller }) {
      owner(caller);
      try {
        const { state } = await account.status();
        if (stopped) throw unavailable();
        if (pending) return { state: "pending", attempt: pending.attempt };
        return { state: failed ? "failed" : state };
      } catch {
        throw unavailable();
      }
    },
    async start(_, { caller }) {
      owner(caller);
      if (pending || changing) throw conflict();
      const active = {
        attempt: crypto.randomUUID(),
        controller: new AbortController(),
        saving: false,
      };
      const { signal } = active.controller;
      pending = active;
      const settle = (state: State) => {
        if (pending !== active) return;
        retire();
        publish(state);
      };
      const timer = setTimeout(() => settle("failed"), PENDING_FOR);
      signal.addEventListener("abort", () => clearTimeout(timer), { once: true });
      publish("pending");
      let received = false;
      try {
        await browser(
          async (redirect) => {
            const { authorizeUrl } = await account.start({ redirectUri: redirect.href });
            return new URL(authorizeUrl);
          },
          async (callback) => {
            if (signal.aborted || received) return;
            received = true;
            try {
              await account.complete({ callbackUrl: callback.href }, () => {
                // A verified write in progress is no longer cancellable, even before its ack.
                active.saving = true;
                clearTimeout(timer);
              });
              settle((await account.status()).state);
            } catch {
              settle("failed");
            }
          },
          signal,
        );
        return { attempt: active.attempt };
      } catch {
        if (!active.saving) settle("failed");
        throw unavailable();
      }
    },
    async cancel({ attempt }, { caller }) {
      owner(caller);
      if (!pending || pending.attempt !== attempt || pending.saving) throw conflict();
      return change(async () => {
        retire();
        return {};
      });
    },
    async logout(_, { caller }) {
      owner(caller);
      if (pending || changing) throw conflict();
      return change(() => account.logout());
    },
  });
  return {
    changed(state: State) {
      if (!pending && !changing) publish(state);
    },
    stop() {
      stopped = true;
      retire();
    },
  };
}
