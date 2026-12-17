import { once } from "node:events";
import { createServer } from "node:http";
import { AUTHORIZE } from "./oauth.js";

/** Only this provider's own tests replace the listener and the system browser. */
export type Browser = (
  authorize: (redirect: URL) => Promise<URL>,
  complete: (callback: URL) => Promise<void>,
  signal: AbortSignal,
) => Promise<void>;

export type OpenBrowser = (address: string, signal: AbortSignal) => Promise<boolean>;

/** Ignore other browser traffic. Only a matching, unambiguous redirect consumes the attempt. */
function callbackFor(redirect: URL, state: string, target: string): URL | undefined {
  if (!target.startsWith(`${redirect.pathname}?`) || target.length > 8192 || target.includes("#"))
    return;
  const callback = new URL(target, redirect);
  const params = callback.searchParams;
  if (!state || params.get("state") !== state || params.getAll("state").length !== 1) return;
  if (params.getAll("client_id").length > 1) return;
  if (params.getAll("code").length + params.getAll("error").length !== 1) return;
  return callback;
}

export function browserWith(launch: OpenBrowser): Browser {
  if (typeof launch !== "function") throw new Error("A browser opener is required.");
  return async (authorize, complete, signal) => {
    if (process.platform !== "darwin") throw new Error("Browser unavailable.");
    let redirect: URL | undefined;
    let state = "";
    let finish: (() => void) | undefined;
    let timer: NodeJS.Timeout | undefined;
    const server = createServer((req, res) => {
      res.setHeader("Cache-Control", "no-store");
      res.setHeader("Referrer-Policy", "no-referrer");
      res.setHeader("X-Content-Type-Options", "nosniff");
      res.setHeader("Content-Security-Policy", "default-src 'none'; frame-ancestors 'none'");
      res.setHeader("Connection", "close");
      if (!redirect || req.method !== "GET" || req.headers.host !== redirect.host) {
        res.writeHead(400).end();
        return;
      }
      if (finish && req.url === "/") {
        res
          .writeHead(200, { "content-type": "text/plain; charset=utf-8" })
          .end("Return to AgentOrg to continue.", finish);
        return;
      }
      const callback = callbackFor(redirect, state, req.url ?? "");
      if (!callback) {
        res.writeHead(404).end();
        return;
      }
      state = "";
      // Drop the query from browser history before closing this one-use listener.
      finish = () => {
        if (!finish) return;
        finish = undefined;
        server.close();
        clear();
        if (!signal.aborted) void complete(callback);
      };
      timer = setTimeout(finish, 1000);
      res.writeHead(303, { location: "/" }).end();
    });
    const clear = () => {
      clearTimeout(timer);
      server.closeAllConnections();
    };
    signal.throwIfAborted();
    const host = "127.0.0.1";
    server.listen({ host, port: 0, exclusive: true, signal });
    signal.addEventListener("abort", clear, { once: true });
    await once(server, "listening", { signal });
    signal.throwIfAborted();
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Listener unavailable.");
    redirect = new URL(`http://${host}:${address.port}/oauth/chatgpt`);
    const url = await authorize(redirect);
    signal.throwIfAborted();
    if (
      url.origin + url.pathname !== AUTHORIZE ||
      url.username ||
      url.password ||
      url.hash ||
      url.searchParams.get("redirect_uri") !== redirect.href ||
      url.searchParams.getAll("redirect_uri").length !== 1 ||
      url.searchParams.getAll("state").length !== 1
    )
      throw new Error("Invalid authorization request.");
    state = url.searchParams.get("state") ?? "";
    if (!state || !(await launch(url.href, signal))) throw new Error("Browser unavailable.");
  };
}
