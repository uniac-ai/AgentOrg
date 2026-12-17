import { accountLogin, llmSession, providerLogin } from "@agentorg/interfaces";
import type { Log } from "@agentorg/sdk";
import { connect } from "@agentorg/sdk/client";
import { browserWith, type OpenBrowser } from "./browser.js";
import { fileStore } from "./file-store.js";
import type { Fetch } from "./oauth.js";
import { serveChatGPT } from "./serve.js";

export interface ChatGPTOptions {
  hubUrl: string;
  /** Its own Actor. It needs no slots: no `storage`, no `net`. */
  actorId: string;
  credential: string;
  /** A private folder of its own, which holds the sign-in. */
  dir: string;
  log?: Log;
  /** Serve the provider-owned Plan flow instead of the legacy login export. */
  localLogin?: OpenBrowser;
  /** How a request leaves, instead of the network. For tests. */
  fetch?: (request: Request, init: RequestInit) => Promise<Response>;
}

export interface ChatGPT {
  /** The model actor left the Hub. */
  readonly closed: Promise<void>;
  /** Stop every response under way and leave the Hub. The sign-in stays. */
  close(): Promise<void>;
}

const quiet: Log = { info() {}, warn() {}, error() {} };

/**
 * ChatGPT exports either provider-owned `plan` or legacy `login`, plus `llm.session@1` as
 * `session`, with its sign-in in its own file and the network directly. It uses the person's plan,
 * never API billing. Only https goes out, and a redirect comes back as it is, never followed with a
 * request's token or form.
 */
export async function startChatGPT(options: ChatGPTOptions): Promise<ChatGPT> {
  const log = options.log ?? quiet;
  const store = fileStore(options.dir, log);
  const send = options.fetch ?? ((request, init) => fetch(request, init));
  const outbound: Fetch = async (request, init) => {
    if (new URL(request.url).protocol !== "https:")
      throw new Error("Only https addresses are reached.");
    // The signal given to fetch itself: a request's own link to one can be collected, and an
    // abort would then reach neither the fetch nor its response's stream.
    return send(request, { redirect: "manual", ...(init?.signal ? { signal: init.signal } : {}) });
  };
  let session: ReturnType<typeof serveChatGPT> | undefined;
  const actor = {
    hubUrl: options.hubUrl,
    actorId: options.actorId,
    credential: options.credential,
    log,
  };
  const browser = options.localLogin === undefined ? undefined : browserWith(options.localLogin);
  const start = (ctx: { exports: Parameters<typeof serveChatGPT>[0] }) => {
    session = serveChatGPT(ctx.exports, { fetch: outbound, store, log, browser });
  };
  const client = browser
    ? await connect({ ...actor, exports: { plan: providerLogin, session: llmSession }, start })
    : await connect({ ...actor, exports: { login: accountLogin, session: llmSession }, start });
  // An unexpected channel loss retires the local callback just like explicit shutdown.
  return {
    closed: client.closed.then(() => session?.stop()),
    async close() {
      session?.stop();
      client.close();
      await client.closed;
    },
  };
}
