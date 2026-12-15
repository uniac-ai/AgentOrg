import { PERSON, type ProviderLoginState, type providerLogin } from "@agentorg/interfaces";
import { type Context, type Interface, Refused } from "@agentorg/sdk";
import type { z } from "zod";
import { type Account, PENDING_FOR } from "./account.js";
import type { Browser } from "./browser.js";

type State = z.output<typeof ProviderLoginState>;
type Plan = Context<Record<never, Interface>, { plan: typeof providerLogin }>["exports"]["plan"];
const unavailable = () => new Refused("unavailable", "ChatGPT sign-in is unavailable. Try again.");

export function servePlan(plan: Plan, account: Account, browser: Browser) {
  let pending: AbortController | undefined;
  let signingOut = false;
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
  function cancel() {
    pending?.abort();
    pending = undefined;
    account.cancel();
  }

  plan.implement({
    async status(_, { caller }) {
      owner(caller);
      try {
        const { state } = await account.status();
        return { state: pending ? "pending" : failed ? "failed" : state };
      } catch {
        throw unavailable();
      }
    },
    async start(_, { caller }) {
      owner(caller);
      if (pending || signingOut) throw new Refused("state", "A sign-in change is in progress.");
      const controller = new AbortController();
      const { signal } = controller;
      pending = controller;
      const settle = (state: State) => {
        if (pending !== controller) return;
        cancel();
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
              await account.complete({ callbackUrl: callback.href });
              settle((await account.status()).state);
            } catch {
              settle("failed");
            }
          },
          signal,
        );
        return {};
      } catch {
        settle("failed");
        throw unavailable();
      }
    },
    async logout(_, { caller }) {
      owner(caller);
      if (signingOut) throw new Refused("state", "Sign-out is in progress.");
      signingOut = true;
      // Cancel closes the browser callback immediately, even on an ineligible account.
      const waitForRevocation = !pending;
      cancel();
      try {
        const result = await account.logout({ waitForRevocation });
        publish("signed_out");
        return result;
      } catch {
        publish("failed");
        throw unavailable();
      } finally {
        signingOut = false;
      }
    },
  });
  return {
    changed(state: State) {
      if (!pending && !signingOut) publish(state);
    },
    stop() {
      stopped = true;
      cancel();
    },
  };
}
