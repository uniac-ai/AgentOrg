import { chmodSync, existsSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { dirname, join, normalize, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { acceptWebSocket, type Hub } from "@agentorg/hub";
import {
  accountLogin,
  agents,
  connections,
  creation,
  hubActors,
  hubAudit,
  hubBindings,
  hubExports,
  hubGrants,
  PERSON,
  skills,
} from "@agentorg/interfaces";
import { describeInterface, Refused } from "@agentorg/sdk";
import { connect } from "@agentorg/sdk/client";
import { WebSocketServer } from "ws";
import { MAX_MESSAGE, type PersonSide, serveSocket } from "./api.js";
import { catalog, isPlan } from "./catalog.js";
import { dashboard } from "./dashboard.js";
import { denied } from "./devices.js";
import { type Computer, Enrollment, type Placement, type Role } from "./enrollment.js";
import { LIVE_MAX, pipeLive, type Ticket } from "./live.js";
import { Notes } from "./notes.js";
import { oauthRoute } from "./oauth.js";
import { deviceCall, deviceCommands, ownerSockets, pair } from "./pairing.js";
import { SignIn } from "./signin.js";

/**
 * The person's slots the gateway declares: every `hub.*` it holds, and what the first run binds
 * (any may be unbound): `login`, the model's account sign-in, and management's three.
 */
const SLOTS = {
  actors: hubActors,
  bindings: hubBindings,
  grants: hubGrants,
  exports: hubExports,
  audit: hubAudit,
  login: accountLogin,
  creation,
  agents,
  connections,
  skills,
};
const STATIC = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "static");
const DESKTOP_PAGES = new Set([
  "/",
  "/index.html",
  "/app.js",
  "/app.css",
  "/icon-16.png",
  "/icon-32.png",
  "/signin",
  "/signin.js",
]);
/**
 * The contract between this core and the frontend it serves, as packages/app's README writes it. A
 * frontend says the one it speaks in its `frontend.json`; one with none speaks the first.
 */
export const FRONTEND_CONTRACT = 1;
/**
 * The frontend to serve: the folder given, else none. A folder that isn't a frontend, or speaks
 * another contract, is refused with what goes together: `version` is this core's.
 */
export function frontendOf(given: string | undefined, version: string): string | undefined {
  const folder = given === undefined ? undefined : resolve(given);
  if (folder === undefined) return undefined;
  if (!existsSync(join(folder, "index.html")))
    throw new Error(`${folder} isn't a frontend: it has no index.html.`);
  // None at all speaks the first; one that isn't an object can't be read.
  let said: unknown = {};
  try {
    said = JSON.parse(readFileSync(join(folder, "frontend.json"), "utf8"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") said = undefined;
  }
  if (said === null || typeof said !== "object" || Array.isArray(said))
    throw new Error(`${folder}'s frontend.json can't be read.`);
  const { version: its, contract = 1 } = said as { version?: unknown; contract?: unknown };
  if (contract !== FRONTEND_CONTRACT)
    throw new Error(
      `The frontend in ${folder}${typeof its === "string" ? `, ${its},` : ""} speaks contract ${JSON.stringify(contract)}, and this core, ${version}, speaks contract ${FRONTEND_CONTRACT}. Use the frontend of the same release as the core.`,
    );
  return folder;
}
/** A request body the gateway reads: a sign-in code, nothing more. */
const MAX_BODY = 2048;
/**
 * The most of one `/api` message that is read. One over the contract's `MAX_MESSAGE` is read only
 * to be refused in words; past this its socket is closed 1009, and nothing else is touched.
 */
const READ_MAX = 16 * MAX_MESSAGE;
/** How long a tab's socket has to say its session. */
const HELLO_TIMEOUT_MS = 10_000;
/** The close code for a socket with no live session: the tab signs in again. */
const SIGN_IN_AGAIN = 4401;

/** A route another part of the app adds, such as the model Actor's sign-in callback (step 5). */
export type Route = (request: IncomingMessage, response: ServerResponse, url: URL) => void;

/** What the gateway starts beside serving, and closes when it stops: the first run's programs. */
export interface Started {
  close(): Promise<void>;
}

export interface GatewayOptions<P extends Started> {
  /** The Hub home. */
  home: string;
  /** The Hub, open in the home: the gateway closes it when it stops. */
  hub: Hub;
  /** Where external Actors reach the Hub. */
  hubUrl: string;
  /** Stop listening at `hubUrl`: the gateway does when it stops, before it closes the Hub. */
  closeListener: () => Promise<void>;
  /**
   * The gateway's port on 127.0.0.1; by default the kept sessions' if it can, else
   * `DEFAULT_PORT`, else any free one.
   */
  port?: number;
  /** The port a fresh home starts on, `DEFAULT_PORT` by default; 0 for any free one. For tests. */
  defaultPort?: number;
  /** Private desktop composition. Ignore the browser home and admit the local view by pipe. */
  embeddedOnly?: boolean;
  /** A trusted HTTPS reverse proxy preserves Host and Origin. The listener remains local. */
  publicOrigin?: string;
  /** Explicit distribution launches accept one-use pairing, without the legacy OAuth route. */
  enrollment?: boolean;
  /** The frontend's folder, if there is one to serve. */
  frontend?: string;
  /** This core's version, which its own frontend has too: the release it comes in. */
  version: string;
  /**
   * The first run, at each start, beside serving: on the person's side, with the home, the Hub's
   * address and the app's log.
   */
  startPrograms: (
    person: PersonSide,
    given: {
      hub: Hub;
      home: string;
      hubUrl: string;
      log: (message: string) => void;
      catalogChanged?: () => void;
      providePlacement?: (placement: Placement) => void;
      provideManagement?: (actor: string) => void;
      provideComputer?: (policy: Computer) => void;
    },
  ) => Promise<P>;
}

export interface Gateway<P> {
  /** The gateway's origin, `http://127.0.0.1:<port>`. */
  readonly url: string;
  /** The frontend it serves, if it serves one. */
  readonly frontend: string | undefined;
  /** Where external Actors reach the Hub. */
  readonly hubUrl: string;
  readonly hub: Hub;
  /** This start's first run: the programs it started, once it's done. */
  readonly firstRun: Promise<P | undefined>;
  /** A fresh one-time sign-in address, `<url>/signin#<code>`. */
  signInUrl(): string;
  /** Single use, on this child's local origin, handed to the native window over its pipe. */
  embeddedTicket(): string;
  /** The local owner's private pipe can bootstrap a frontend-free coordinator. */
  invite(role: Role): { origin: string; code: string };
  /** Serve `path` with `route`, for another part of the app. */
  route(path: string, route: Route): void;
  close(): Promise<void>;
  /**
   * Settles once the app has stopped: `lost` when the person's channel ended under it (another
   * program took it, or the Hub went), so it stopped itself.
   */
  readonly closed: Promise<{ lost: boolean }>;
}

/** A line of the app's log on standard error, beginning with its time in UTC. */
const log = (message: string) => process.stderr.write(`${new Date().toISOString()} ${message}\n`);

/** The port a fresh home starts on, when it is free. */
export const DEFAULT_PORT = 7731;

/** The port the kept sessions were given at, if any are kept. */
function keptPort(sessions: string): number | undefined {
  try {
    const { at } = JSON.parse(readFileSync(sessions, "utf8")) as { at?: unknown };
    const port = /^http:\/\/127\.0\.0\.1:(\d+)$/.exec(String(at))?.[1];
    return port === undefined ? undefined : Number(port);
  } catch {
    return undefined;
  }
}

/** Write a file only its owner reads, all at once. */
function writePrivate(file: string, text: string) {
  writeFileSync(`${file}.tmp`, text, { mode: 0o600 });
  renameSync(`${file}.tmp`, file);
  chmodSync(file, 0o600);
}

/**
 * The app: a Hub in this process, and the person's gateway, its single running instance. The
 * gateway holds the person's one channel to the Hub. Browser tabs and the CLI are the person's UIs,
 * not channels: they reach the gateway at `/api`, and their calls run through the person's slots,
 * and the person's notes are the app's own file. The Hub, what it starts beside serving, and the
 * frontend's folder are handed in.
 */
export async function startGateway<P extends Started>(
  options: GatewayOptions<P>,
): Promise<Gateway<P>> {
  const { hub, hubUrl, closeListener, startPrograms } = options;
  const { publicOrigin } = options;
  const desktop = options.embeddedOnly === true;
  const external = publicOrigin === undefined ? undefined : URL.parse(publicOrigin);
  const before = hub.state.declaration(PERSON, "slot", "creation");
  const expected = describeInterface(creation);
  if (
    (desktop && (!options.frontend || publicOrigin !== undefined)) ||
    (publicOrigin !== undefined &&
      (!external ||
        external.origin !== publicOrigin ||
        external.protocol !== "https:" ||
        external.port === "0" ||
        !options.enrollment)) ||
    (before &&
      (before.dynamic || before.iface.id !== expected.id || before.iface.hash !== expected.hash))
  ) {
    await closeListener();
    hub.close();
    throw new Error("Invalid coordinator origin or conflicting creation slot.");
  }
  // A frontend that won't do refuses the start.
  const frontend = frontendOf(options.frontend, options.version);
  const home = resolve(options.home);

  // A tab signed in before the app last stopped is still signed in, if the app is at the address
  // it was then: what is kept is each session's hash, in a file only its owner reads. At another
  // address they are dropped. A tab keeps its session by address, so it couldn't say one here, and
  // a tab left open on the old address goes on saying its session to whatever answers there.
  const sessions = join(home, "sessions.json");
  let enrollment: Enrollment | undefined;
  let placement: Placement | undefined;
  let computer: Computer | undefined;
  let management: string | undefined;
  const signIn = new SignIn({
    active: (id) => enrollment?.active(id) === true,
    kept: desktop
      ? undefined
      : {
          read() {
            try {
              return (JSON.parse(readFileSync(sessions, "utf8")) as { hashes?: unknown }).hashes;
            } catch {
              // None kept, or none that reads back.
              return undefined;
            }
          },
          write(hashes) {
            try {
              writePrivate(sessions, `${JSON.stringify({ at: origin, hashes })}\n`);
            } catch {
              // A home that can't be written still signs the tab in: only the next start forgets it.
            }
          },
        },
  });
  const credential = readFileSync(join(home, "person-credential"), "utf8").trim();
  const owners = ownerSockets(signIn);
  /** The app's own notes: what the shell remembers. */
  const notes = new Notes(join(home, "app-notes.json"));
  let origin = "";
  const server = createServer((request, response) => {
    if (!origin) return void response.writeHead(503).end();
    void handle(request, response).catch(() => {
      if (!response.headersSent) response.writeHead(500);
      response.end();
    });
  });
  const listenOn = (port: number) =>
    new Promise<void>((done, failed) => {
      server.once("error", failed);
      server.listen(port, "127.0.0.1", () => done());
    });
  let local: ReturnType<typeof Enrollment.local> | undefined;
  if (desktop) {
    // Reserve the exact enrolled port before a person hello can change any grants.
    // An unavailable address is a startup failure even when the shell could use another.
    try {
      if (options.enrollment) local = Enrollment.local(hub);
      if (
        options.port === DEFAULT_PORT ||
        (local?.port && options.port && local.port !== options.port)
      )
        throw denied();
      await listenOn(local?.port ?? options.port ?? 0);
    } catch {
      await closeListener();
      hub.close();
      throw new Error("The desktop coordinator could not use its local enrollment address.");
    }
  }
  const person = await connect({
    hubUrl,
    actorId: PERSON,
    credential,
    slots: SLOTS,
  }).catch(async (error) => {
    if (server.listening) {
      server.closeAllConnections();
      await new Promise<void>((done) => server.close(() => done()));
    }
    await closeListener();
    hub.close();
    throw error;
  });

  /** A slot exposed to the person at run time: here exactly while it is bound. */
  const availability = catalog(hub, person, () => placement);
  const exposedSlot = (slot: string) =>
    person.exposed().find((one) => one.slot === slot && !isPlan(one));
  const personSide: PersonSide = {
    async call(slot, method, input) {
      if (slot === "store") return notes.call(method, input);
      if (slot === "$devices") return deviceCall(enrollment, method, input);
      if (slot === "creation") {
        const binding = hub.state.binding(PERSON, slot);
        if (
          !management ||
          binding?.provider !== management ||
          binding.export !== "creation" ||
          binding.mismatched ||
          binding.exposed
        )
          throw new Refused("unavailable", "Management is unavailable.");
      }
      if (slot === "login" && options.enrollment) throw denied();
      const exposed = Object.hasOwn(SLOTS, slot) ? undefined : exposedSlot(slot);
      if (!exposed && !Object.hasOwn(SLOTS, slot))
        throw new Refused("invalid", `The person has no slot ${slot}.`);
      const calls = (exposed?.call ?? person.slots[slot as keyof typeof SLOTS].call) as Record<
        string,
        ((input: unknown) => Promise<unknown>) | undefined
      >;
      const call = Object.hasOwn(calls, method) ? calls[method] : undefined;
      if (!call) throw new Refused("invalid", `${slot} has no method ${method}.`);
      return call(input);
    },
    subscribe(slot, event, send) {
      if (slot === "$catalog" && event === "changed") return availability.subscribe(send);
      if (slot === "login" && options.enrollment) throw denied();
      const exposed = Object.hasOwn(SLOTS, slot) ? undefined : exposedSlot(slot);
      if (!exposed && !Object.hasOwn(SLOTS, slot))
        throw new Refused("invalid", `The person has no slot ${slot}.`);
      const handle = (exposed ?? person.slots[slot as keyof typeof SLOTS]) as unknown as {
        on(event: string, fn: (payload: unknown) => void): () => void;
      };
      try {
        return handle.on(event, send);
      } catch {
        throw new Refused("invalid", `${slot} has no event ${event}.`);
      }
    },
  };
  // The first run, beside serving: the shell follows the person's bindings as they're made, so it
  // needn't wait. What it can't do is logged and tried at the next start.
  let ran: Promise<P | undefined> = Promise.resolve(undefined);
  const start = () =>
    startPrograms(personSide, {
      hub,
      home,
      hubUrl,
      log,
      catalogChanged: availability.changed,
      providePlacement: (current) => {
        placement = current;
        availability.changed();
      },
      provideManagement: (actor) => {
        if (actor !== management) computer = undefined;
        management = actor;
        availability.changed();
      },
      provideComputer: (policy) => {
        computer = policy;
        availability.changed();
      },
    }).catch((error: unknown) => {
      log(`First run didn't work: ${error instanceof Error ? error.message : String(error)}`);
      return undefined;
    });

  /** The app's own pages: scripts and styles from here only, framed by nothing. */
  const appCsp = (target: string) =>
    [
      "default-src 'self'",
      "script-src 'self'",
      "style-src 'self' 'unsafe-inline'",
      "img-src 'self' data:",
      `connect-src 'self' ${target.replace(/^http/, "ws")}`,
      "frame-src 'none'",
      "object-src 'none'",
      "base-uri 'none'",
      "form-action 'self'",
      "frame-ancestors 'none'",
    ].join("; ");
  // Where ChatGPT sends the browser back after sign-in.
  const routes = new Map<string, Route>();
  if (!options.enrollment && !desktop) routes.set("/oauth/chatgpt", oauthRoute(personSide));
  const targetOf = (request: IncomingMessage) => {
    const host = request.headers.host;
    if (host && origin && host === origin.slice("http://".length)) return origin;
    return host && external && host === external.host ? publicOrigin : undefined;
  };

  const handle = async (request: IncomingMessage, response: ServerResponse) => {
    // Loopback only answers its own name: a page that rebinds DNS to 127.0.0.1 gets nothing.
    const target = targetOf(request);
    if (!target) return void response.writeHead(421).end();
    const url = URL.parse(request.url ?? "/", target);
    if (!url || url.origin !== target) return void response.writeHead(400).end();
    if (desktop && request.headers.authorization !== undefined)
      return void response.writeHead(403).end();
    if (url.pathname.startsWith("/provider/") && enrollment && target === (publicOrigin ?? origin))
      return pair(enrollment, request, response, readBody);
    if (desktop) {
      if (
        (request.headers.origin !== undefined && request.headers.origin !== origin) ||
        (request.method === "POST"
          ? request.url !== "/api/session" || request.headers["content-type"] !== "application/json"
          : !DESKTOP_PAGES.has(request.url ?? ""))
      )
        return void response.writeHead(403).end();
    }
    const route = !desktop && routes.get(url.pathname);
    if (route) return route(request, response, url);
    if (url.pathname === "/api/session" && request.method === "POST") {
      // Same-origin only: a cross-site form can't trade a code it saw.
      if (request.headers.origin !== target) return void response.writeHead(403).end();
      const body = await readBody(request);
      let code: unknown;
      try {
        code = (JSON.parse(body) as { code?: unknown }).code;
      } catch {
        return void response.writeHead(400).end();
      }
      const session = signIn.redeem(code, target);
      if (!session) return void response.writeHead(403).end();
      // In the body, for the shell's own storage: a cookie would reach every port on 127.0.0.1.
      response.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
      return void response.end(JSON.stringify({ session }));
    }
    if (!desktop && url.pathname === "/api/code" && request.method === "POST") {
      // The CLI's way to sign a browser in again: a fresh code, for its token only.
      if (target !== origin || !signIn.isCli(request.headers.authorization))
        return void response.writeHead(401).end();
      response.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
      return void response.end(JSON.stringify({ code: signIn.code() }));
    }
    if (request.method !== "GET" && request.method !== "HEAD")
      return void response.writeHead(405).end();
    const file =
      url.pathname === "/signin" || url.pathname === "/signin.js"
        ? join(STATIC, url.pathname === "/signin" ? "signin.html" : "signin.js")
        : frontend
          ? staticFile(frontend, url.pathname)
          : url.pathname === "/"
            ? join(STATIC, "no-frontend.html")
            : undefined;
    if (!file) return void response.writeHead(404).end();
    let body: Buffer;
    try {
      body = readFileSync(file);
    } catch {
      return void response.writeHead(404).end();
    }
    response.writeHead(200, {
      "Content-Type": contentType(file),
      "Content-Security-Policy": appCsp(target),
      "X-Content-Type-Options": "nosniff",
      "X-Frame-Options": "DENY",
      "Referrer-Policy": "no-referrer",
      "Cache-Control": desktop ? "no-store" : "no-cache",
    });
    response.end(request.method === "HEAD" ? undefined : body);
  };
  const sockets = new WebSocketServer({ noServer: true, maxPayload: READ_MAX });
  // A channel or route replacement cannot inherit the preceding manager's authority.
  const unwatchManager = hub.onDisconnected((id) => {
    if (id === management) computer = undefined;
  });
  const unwatchRoute = hub.state.onBindingsRemoved((removed) => {
    if (removed.some((b) => b.consumer === PERSON && b.slot === "agents")) computer = undefined;
  });
  // Only a verified, current person route may advertise or initialize a desktop role.
  const currentComputer = () => {
    if (!computer?.setup || !management || !hub.connected(management)) return;
    const binding = hub.state.binding(PERSON, "agents");
    if (
      binding?.provider === management &&
      binding.export === "agents" &&
      !binding.exposed &&
      !binding.mismatched
    )
      return computer;
  };
  const page = dashboard(hub.state, personSide, currentComputer);
  const lives = new WebSocketServer({ noServer: true, maxPayload: LIVE_MAX });
  const providers = new WebSocketServer({ noServer: true, maxPayload: READ_MAX });
  server.on("upgrade", (request, socket, head) => {
    // An upgraded socket has no error handler of its own: a client that resets would crash the app.
    socket.on("error", () => socket.destroy());
    const target = targetOf(request);
    const admit = enrollment?.admit;
    if (
      admit &&
      target === (publicOrigin ?? origin) &&
      request.url === "/provider/hub" &&
      (!desktop || request.headers.authorization === undefined) &&
      request.headers.origin === undefined
    )
      return providers.handleUpgrade(request, socket, head, (ws) =>
        acceptWebSocket(hub, ws, admit),
      );
    const url = target && URL.parse(request.url ?? "/", target);
    const cli =
      target === origin &&
      (!desktop || (request.url === "/api" && request.headers.origin === undefined)) &&
      signIn.isCli(request.headers.authorization);
    const allowed =
      url &&
      url.origin === target &&
      (url.pathname === "/api" || url.pathname === "/live") &&
      (cli ||
        (request.headers.origin === target &&
          (!desktop ||
            (request.headers.authorization === undefined &&
              request.url === url.pathname + url.search &&
              (url.pathname === "/live" || !url.search)))));
    if (!allowed) {
      socket.end("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n");
      return;
    }
    if (url.pathname === "/live") {
      const query = url.searchParams;
      return lives.handleUpgrade(request, socket, head, (ws) =>
        pipeLive(ws, {
          cli,
          isSession: (session) => owners.admit(ws, session, url.origin),
          ticket: async () =>
            (await personSide.call("agents", "live", {
              agent: query.get("agent"),
              instance: query.get("instance"),
              surface: query.get("surface"),
              mode: query.get("mode") ?? "watch",
            })) as Ticket,
        }),
      );
    }
    sockets.handleUpgrade(request, socket, head, (ws) => {
      let served: ReturnType<typeof serveSocket> | undefined;
      const serve = () => {
        const socket = {
          send: (text: string) => ws.send(text),
          close: (code?: number, reason?: string) => ws.close(code, reason),
        };
        if (desktop && cli) {
          served = serveSocket(socket, { person: deviceCommands(enrollment) });
          return;
        }
        const plan = availability.forOwner();
        const side = cli ? personSide : page;
        served = serveSocket(socket, {
          person: {
            ...side,
            call: (slot, method, input) =>
              slot === "$plan" ? plan(method, input) : side.call(slot, method, input),
          },
        });
      };
      // The CLI is in by its token; a tab says its session first, or is closed.
      if (cli) serve();
      const timer = cli
        ? undefined
        : setTimeout(() => ws.close(SIGN_IN_AGAIN, "No session"), HELLO_TIMEOUT_MS);
      ws.on("message", (data, isBinary) => {
        if (isBinary) return;
        if (served) return served.receive(String(data));
        clearTimeout(timer);
        // Before its session is said, a socket is read no further than one message carries.
        if ((data as Buffer).length > MAX_MESSAGE) return ws.close(SIGN_IN_AGAIN, "Sign in again");
        let hello: { op?: unknown; session?: unknown } | undefined;
        try {
          hello = JSON.parse(String(data));
        } catch {
          // Not a hello.
        }
        if (hello?.op !== "hello" || !owners.admit(ws, hello.session, url.origin))
          return ws.close(SIGN_IN_AGAIN, "Sign in again");
        serve();
        ws.send(JSON.stringify({ op: "hello" }));
      });
      ws.on("close", () => {
        clearTimeout(timer);
        served?.closed();
      });
      // A socket's own trouble, such as a message too large to read, which it closes for itself:
      // unheard, it would end the app.
      ws.on("error", () => {});
    });
  });

  // With no port asked for, the one the kept sessions were given at, so a tab left open is still
  // signed in; else the default; and if that can't be had either, any free one.
  if (!desktop) {
    const kept = keptPort(sessions);
    const fresh = options.defaultPort ?? DEFAULT_PORT;
    await (options.port === undefined
      ? (kept === undefined || kept === fresh
          ? listenOn(fresh)
          : listenOn(kept).catch(() => listenOn(fresh))
        ).catch(() => listenOn(0))
      : listenOn(options.port)
    ).catch(async (error) => {
      person.close();
      await closeListener();
      hub.close();
      throw error;
    });
  }
  const { port } = server.address() as AddressInfo;
  // At another address the kept sessions are dropped, before anything is answered.
  if (!desktop && keptPort(sessions) !== port) rmSync(sessions, { force: true });
  origin = `http://127.0.0.1:${port}`;
  writePrivate(join(home, "cli-token"), `${signIn.cliToken}\n`);
  writePrivate(
    join(home, "app.json"),
    `${JSON.stringify({ url: origin, pid: process.pid, version: options.version })}\n`,
  );

  let closing: Promise<void> | undefined;
  let stopped = () => {};
  let lost = false;
  const closed = new Promise<{ lost: boolean }>((done) => {
    stopped = () => done({ lost });
    // The person's channel gone (taken over, or the Hub gone): the gateway can't serve, so it stops.
    void person.closed.then(() => {
      if (!closing) {
        lost = true;
        void close();
      }
    });
  });
  const close = () => {
    closing ??= (async () => {
      signIn.retireView("");
      // A first run still going finishes first, so it isn't cut off half way.
      const programs = await ran;
      const ours = (file: string, text: string) => {
        if (file === "cli-token") return text.trim() === signIn.cliToken;
        if (file === "url") return text.trim() === hubUrl;
        try {
          return (JSON.parse(text) as { pid?: unknown }).pid === process.pid;
        } catch {
          return false;
        }
      };
      // Only ours: another app or Hub may have taken the home since.
      for (const file of ["app.json", "cli-token", "url"])
        try {
          if (ours(file, readFileSync(join(home, file), "utf8"))) rmSync(join(home, file));
        } catch {
          // Already gone.
        }
      for (const server of [sockets, lives, providers]) {
        for (const client of server.clients) client.terminate();
        server.close();
      }
      // server.close waits for every open connection; a tab still connected (a keep-alive request,
      // a socket reconnecting) would hold the app open, so they are all closed now.
      const serverClosed = new Promise<void>((done) => server.close(() => done()));
      server.closeAllConnections();
      await serverClosed;
      enrollment?.close();
      unwatchManager();
      unwatchRoute();
      availability.close();
      await programs?.close();
      person.close();
      await person.closed;
      await closeListener();
      hub.close();
      stopped();
    })();
    return closing;
  };
  if (options.enrollment) {
    try {
      enrollment = new Enrollment(
        hub,
        signIn,
        local?.open(origin) ?? publicOrigin ?? origin,
        () => placement,
        owners.revoke,
        Date.now,
        currentComputer,
      );
    } catch {
      await close();
      throw new Error("The coordinator could not open its device records.");
    }
  }
  ran = start();
  return {
    url: origin,
    frontend,
    hubUrl,
    hub,
    firstRun: ran,
    signInUrl: () => {
      if (desktop) throw denied();
      return `${origin}/signin#${signIn.code()}`;
    },
    embeddedTicket: () => {
      if (closing || !desktop) throw denied();
      return signIn.embeddedCode(origin);
    },
    invite: (role) => {
      if (!enrollment) throw denied();
      return enrollment.invite(role);
    },
    route: (path, route) => void routes.set(path, route),
    close,
    closed,
  };
}

/** A file of the shell's static tree for a path, or none if it would leave the tree. */
function staticFile(root: string, path: string): string | undefined {
  const base = resolve(root);
  let relative: string;
  try {
    relative = path === "/" ? "index.html" : decodeURIComponent(path).slice(1);
  } catch {
    return undefined;
  }
  const file = normalize(join(base, relative));
  return file.startsWith(base + sep) ? file : undefined;
}

function contentType(file: string): string {
  if (file.endsWith(".html")) return "text/html; charset=utf-8";
  if (file.endsWith(".js")) return "text/javascript; charset=utf-8";
  if (file.endsWith(".css")) return "text/css; charset=utf-8";
  if (file.endsWith(".svg")) return "image/svg+xml";
  if (file.endsWith(".png")) return "image/png";
  return "application/octet-stream";
}

function readBody(request: IncomingMessage): Promise<string> {
  return new Promise((done, failed) => {
    let body = "";
    request.setEncoding("utf8");
    request.on("data", (chunk: string) => {
      body += chunk;
      if (body.length > MAX_BODY) {
        request.destroy();
        failed(new Refused("too_large", "The body is too large."));
      }
    });
    request.on("end", () => done(body));
    request.on("error", failed);
  });
}
