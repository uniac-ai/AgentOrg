// A detached page serves only this build's assets. No upstream address or device state is
// injected into the shell. Its only dynamic routes are the browser's own Gateway endpoints.
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer, type IncomingHttpHeaders, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import type { Duplex } from "node:stream";
import type Socket from "ws";

const assets = new Map([
  ["/", "text/html"],
  ["/index.html", "text/html"],
  ["/app.js", "text/javascript"],
  ["/app.css", "text/css"],
  ["/icon-16.png", "image/png"],
  ["/icon-32.png", "image/png"],
]);

export function pageRoute(
  local: string,
  headers: IncomingHttpHeaders,
  method: string,
  path: string,
) {
  if (
    headers.host !== new URL(local).host ||
    headers.authorization !== undefined ||
    (headers.origin !== undefined && headers.origin !== local)
  )
    return;
  if (method === "GET" || method === "HEAD")
    return assets.has(path) || path === "/signin" || path === "/signin.js" ? path : undefined;
  if (headers.origin !== local) return;
  if (method === "POST" && path === "/api/session") return path;
  if (method !== "WS") return;
  if (path === "/api") return path;
  if (!path.startsWith("/live?") || /[#\\]/.test(path)) return;
  const params = new URLSearchParams(path.slice(6));
  const keys = ["agent", "instance", "surface", "mode"];
  if ([...params.keys()].every((key) => keys.includes(key) && params.getAll(key).length === 1))
    return path;
}

/** The browser can redeem one local handoff. The upstream bootstrap stays inside the adapter. */
export function browserHandoff(now = Date.now) {
  let current: { local: string; upstream: string; until: number } | undefined;
  return {
    issue(upstream: string) {
      const local = randomBytes(32).toString("base64url");
      current = { local, upstream, until: now() + 60_000 };
      return local;
    },
    clear() {
      current = undefined;
    },
    redeem(code: unknown) {
      if (!current || code !== current.local) return;
      const { upstream, until } = current;
      current = undefined;
      if (now() < until) return upstream;
    },
  };
}

async function browserCode(req: IncomingMessage) {
  if (req.headers["content-type"] !== "application/json") return;
  let text = "";
  for await (const part of req) {
    text += part;
    if (text.length > 1024) return;
  }
  return JSON.parse(text).code;
}

export async function serveFrontend(
  folder: string,
  bootstrap: string,
  coordinator: string,
  port: number,
  startup: AbortSignal,
) {
  startup.throwIfAborted();
  const { default: WebSocket, WebSocketServer } = await import("ws");
  startup.throwIfAborted();
  const signin = readFileSync(join(bootstrap, "signin.html"));
  const script = readFileSync(join(bootstrap, "signin.js"));
  const handoff = browserHandoff();
  const shutdown = new AbortController();
  let local = "";
  const server = createServer(async (req, res) => {
    try {
      const path = pageRoute(local, req.headers, req.method ?? "", req.url ?? "");
      if (!path) return void res.writeHead(403).end();
      let type = assets.get(path);
      let body: Buffer;
      if (type) {
        body = readFileSync(join(folder, path === "/" ? "index.html" : path.slice(1)));
      } else if (path === "/signin" || path === "/signin.js") {
        type = path === "/signin" ? "text/html" : "text/javascript";
        body = path === "/signin" ? signin : script;
      } else {
        const code = handoff.redeem(await browserCode(req));
        if (!code) return void res.writeHead(403).end();
        const reply = await fetch(`${coordinator}/api/session`, {
          method: "POST",
          redirect: "error",
          cache: "no-store",
          signal: AbortSignal.any([shutdown.signal, AbortSignal.timeout(15_000)]),
          headers: { Origin: coordinator, "Content-Type": "application/json" },
          body: JSON.stringify({ code }),
        });
        if (!reply.ok) return void res.writeHead(403).end();
        type = "application/json";
        const { session } = (await reply.json()) as { session: unknown };
        if (typeof session !== "string" || !session) return void res.writeHead(403).end();
        body = Buffer.from(JSON.stringify({ session }));
      }
      res.writeHead(200, {
        "Content-Type": type,
        "Content-Security-Policy": `default-src 'self'; connect-src 'self' ${local.replace(/^http/, "ws")}; style-src 'self' 'unsafe-inline'; img-src 'self' data:; frame-src 'none'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'`,
        "X-Frame-Options": "DENY",
        "X-Content-Type-Options": "nosniff",
        "Referrer-Policy": "no-referrer",
        "Cache-Control": "no-store",
      });
      res.end(req.method === "HEAD" ? undefined : body);
    } catch {
      res.writeHead(502).end();
    }
  });

  // Complete the upstream handshake first, so the tab's first message needs no queue.
  const ws = new WebSocketServer({ noServer: true, maxPayload: 16 * 1024 * 1024 });
  const upgrades = new Set<Duplex>();
  server.on("upgrade", (req, socket, head) => {
    socket.on("error", () => socket.destroy());
    const path = pageRoute(local, req.headers, "WS", req.url ?? "");
    if (req.method !== "GET" || !path) return void socket.destroy();
    const peer = new WebSocket(coordinator.replace(/^http/, "ws") + path, {
      origin: coordinator,
      followRedirects: false,
      handshakeTimeout: 15_000,
      perMessageDeflate: false,
    });
    upgrades.add(socket);
    socket.once("close", () => {
      upgrades.delete(socket);
      peer.terminate();
    });
    peer.on("error", () => socket.destroy());
    peer.once("open", () => {
      if (socket.destroyed) return peer.terminate();
      ws.handleUpgrade(req, socket, head, (page) => {
        const forward = (from: Socket, to: Socket) => {
          from.on("message", (bytes, binary) => {
            if (to.bufferedAmount > 16 * 1024 * 1024) return socket.destroy();
            to.send(bytes, { binary }, (error) => {
              if (error) socket.destroy();
            });
          });
          from.on("close", (code) => to.close(code >= 3000 && code < 5000 ? code : 1000));
        };
        page.on("error", () => socket.destroy());
        forward(peer, page);
        forward(page, peer);
      });
    });
  });
  await new Promise<void>((done, fail) => {
    server.once("error", fail);
    server.listen(port, "127.0.0.1", done);
  });
  local = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    url: local,
    signInUrl: (code: string) => `${local}/signin#${handoff.issue(code)}`,
    embeddedTicket: handoff.issue,
    async close() {
      handoff.clear();
      shutdown.abort();
      const closed = new Promise<void>((done) => server.close(() => done()));
      for (const socket of upgrades) socket.destroy();
      server.closeAllConnections();
      ws.close();
      await closed;
    },
  };
}
