// What ChatGPT is, however it is run: its two exports, on a way out and a place to keep the sign-in.
import type { accountLogin, llmSession, providerLogin } from "@agentorg/interfaces";
import type { Context, Interface, Log } from "@agentorg/sdk";
import { createAccount, type Store } from "./account.js";
import type { Browser } from "./browser.js";
import { servePlan } from "./login.js";
import type { Fetch } from "./oauth.js";
import { createSession } from "./responses.js";

type Slots = Record<never, Interface>;
type Session = { session: typeof llmSession };
type Exports =
  | Context<Slots, Session & { login: typeof accountLogin }>["exports"]
  | Context<Slots, Session & { plan: typeof providerLogin }>["exports"];

export function serveChatGPT(
  exports: Exports,
  options: {
    fetch: Fetch;
    store: Store;
    log: Log;
    /** The local browser handoff, replaced in memory by unit tests. */
    browser?: Browser;
    /** How a wait between two tries of a response is spent, and the time. For tests. */
    wait?: (ms: number, signal: AbortSignal) => Promise<void>;
    now?: () => number;
    /** How long a try may get nothing before it is given up. For tests. */
    stallMs?: number;
  },
) {
  const { store, log } = options;
  /** Only model traffic is logged. No addresses, headers or content from sign-in. */
  const fetch: Fetch = async (request, init) => {
    const { method } = request;
    const { host } = new URL(request.url);
    const response = await options.fetch(request, init);
    log.info("request", {
      method,
      host,
      status: response.status,
    });
    return response;
  };
  let session: ReturnType<typeof createSession> | undefined;
  const lifetime = new AbortController();
  let plan: ReturnType<typeof servePlan> | undefined;
  const account = createAccount({
    fetch: (request, init) => {
      const signals = [lifetime.signal, AbortSignal.timeout(30_000)];
      if (init?.signal) signals.push(init.signal);
      return options.fetch(request, { signal: AbortSignal.any(signals) });
    },
    store,
    keepIneligible: "plan" in exports,
    changed(state) {
      session?.reset();
      if ("login" in exports) exports.login.emit("changed", { state });
      else plan?.changed(state);
    },
  });
  const started = createSession({
    fetch,
    account,
    ...(options.wait ? { wait: options.wait } : {}),
    ...(options.now ? { now: options.now } : {}),
    ...(options.stallMs ? { stallMs: options.stallMs } : {}),
    log,
    // Each consumer's text goes to that consumer alone.
    delta: (caller, requestId, text, call) =>
      exports.session.emit("delta", { requestId, text, ...(call ? { call } : {}) }, { to: caller }),
    retrying: (caller, requestId, retry) =>
      exports.session.emit("retrying", { requestId, ...retry }, { to: caller }),
  });
  session = started;
  if ("plan" in exports) {
    if (!options.browser) throw new Error("The Plan provider requires a browser opener.");
    plan = servePlan(exports.plan, account, options.browser);
  } else
    exports.login.implement({
      status: () => account.status(),
      start: (input) => account.start(input),
      complete: (input) => account.complete(input),
      logout: () => account.logout(),
    });
  exports.session.implement({
    models: () => started.models(),
    respond: (input, { caller }) => started.respond(input, caller),
    cancel: (input, { caller }) => started.cancel(input, caller),
  });
  return {
    ...started,
    stop() {
      if (lifetime.signal.aborted) return;
      lifetime.abort();
      if (plan) plan.stop();
      else account.cancel();
      started.stop();
    },
  };
}
