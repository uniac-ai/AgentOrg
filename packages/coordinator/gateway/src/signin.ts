import { createHash, randomBytes, timingSafeEqual } from "node:crypto";

/** How long a sign-in code works. */
const CODE_TTL_MS = 60_000;
/** Codes not yet used; past it, the oldest go, so nothing grows without bound. */
const MAX_CODES = 16;
const SESSIONS_MAX = 256;

const token = () => randomBytes(32).toString("base64url");
/** What is kept of a session: enough to know it again, and nothing that signs anyone in. */
const hashOf = (session: string) => createHash("sha256").update(session).digest("base64url");
const same = (a: string, b: string) => {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
};

/** Where the sessions' hashes outlast the app: read once, when first needed, and written at each sign-in. */
export interface KeptSessions {
  /** What was written last; anything that isn't a list is read as none. */
  read(): unknown;
  write(hashes: string[]): void;
}

/**
 * Who may use the gateway: browser tabs with a session, made from a one-time code, and the CLI
 * with the token in the home. A code works once, within 60 s, and travels in a browser fragment
 * or a private desktop handoff. A session is a random id of which the gateway holds only a
 * hash. With `kept`, the hashes outlast the app, so a tab is still signed in when the app starts
 * again; a session ends only when `SESSIONS_MAX` newer ones have been given.
 * It is no cookie, which every port on 127.0.0.1 would receive: the shell keeps it in its origin's
 * own storage and says it in its socket's first message.
 */
export class SignIn {
  readonly cliToken = token();
  readonly #codes = new Map<string, { expires: number; device?: string }>();
  // One view per enrolled owner and one for the local child. Neither hash goes to disk.
  readonly #views = new Map<
    string,
    { origin: string; code: string; expires: number; session?: string; sockets: Set<() => void> }
  >();
  readonly #active?: (device: string) => boolean;
  /** The hash of each session, the oldest first. */
  readonly #sessions = new Set<string>();
  readonly #now: () => number;
  readonly #kept: KeptSessions | undefined;
  #restored = false;

  constructor(
    options: { now?: () => number; kept?: KeptSessions; active?: (device: string) => boolean } = {},
  ) {
    this.#now = options.now ?? Date.now;
    this.#kept = options.kept;
    this.#active = options.active;
  }

  /** Take back what was kept, the first time a session is given or asked about. */
  #restore() {
    if (this.#restored) return;
    this.#restored = true;
    const read = this.#kept?.read();
    const hashes = Array.isArray(read) ? read : [];
    for (const hash of hashes.slice(-SESSIONS_MAX))
      if (typeof hash === "string") this.#sessions.add(hash);
  }

  /** A new one-time code, for `/signin#<code>`. */
  code(device?: string): string {
    const code = token();
    this.#codes.set(code, { expires: this.#now() + CODE_TTL_MS, device });
    while (this.#codes.size > MAX_CODES)
      this.#codes.delete(this.#codes.keys().next().value as string);
    return code;
  }

  embeddedCode(origin: string, device = ""): string {
    this.retireView(device);
    const code = token();
    this.#views.set(device, {
      origin,
      code: hashOf(code),
      expires: this.#now() + CODE_TTL_MS,
      sockets: new Set(),
    });
    return code;
  }

  /** The adapter keeps the original ticket until close. Late cleanup cannot retire its successor. */
  retireEmbedded(code: string) {
    const digest = hashOf(code);
    for (const [device, view] of this.#views) if (same(view.code, digest)) this.retireView(device);
  }

  retireView(device: string) {
    const view = this.#views.get(device);
    if (!view) return;
    this.#views.delete(device);
    for (const end of view.sockets) end();
  }

  /** Trade a code for a session: once, within its time; anything else is `undefined`. */
  redeem(code: unknown, origin?: string): string | undefined {
    if (typeof code !== "string") return undefined;
    const digest = hashOf(code);
    for (const [device, view] of this.#views) {
      if (!same(view.code, digest)) continue;
      if (
        view.session ||
        view.origin !== origin ||
        this.#now() >= view.expires ||
        (device && !this.#active?.(device))
      )
        return undefined;
      const session = device ? `${device}.${token()}` : token();
      view.session = hashOf(session);
      return session;
    }
    let found: string | undefined;
    for (const known of this.#codes.keys()) if (same(known, code)) found = known;
    if (!found) return undefined;
    const entry = this.#codes.get(found);
    this.#codes.delete(found);
    if (!entry || this.#now() > entry.expires || (entry.device && !this.#active?.(entry.device)))
      return undefined;
    // Bind the public device id into the hash. Removing or changing it invalidates the session.
    const session = entry.device ? `${entry.device}.${token()}` : token();
    this.#restore();
    this.#sessions.add(hashOf(session));
    while (this.#sessions.size > SESSIONS_MAX)
      this.#sessions.delete(this.#sessions.values().next().value as string);
    // Kept before it is given: a session the tab holds is one a restart still knows.
    this.#kept?.write([...this.#sessions]);
    return session;
  }

  /** Whether a session is live. */
  isSession(session: unknown, origin?: string): boolean {
    return !!this.owner(session, origin);
  }

  /** API and live pipes have exactly the lifetime of the view that authorized them. */
  owner(
    session: unknown,
    origin?: string,
  ): { device: string; sockets?: Set<() => void> } | undefined {
    if (typeof session !== "string") return;
    const separator = session.indexOf(".");
    const device = separator < 0 ? "" : session.slice(0, separator);
    if (device && !this.#active?.(device)) return;
    const hash = hashOf(session);
    const view = this.#views.get(device);
    if (view?.session && same(view.session, hash))
      return view.origin === origin ? { device, sockets: view.sockets } : undefined;
    this.#restore();
    for (const known of this.#sessions) if (same(known, hash)) return { device };
  }

  /** Whether an `Authorization` header carries the CLI's token. */
  isCli(authorization: string | undefined): boolean {
    const match = /^Bearer (\S+)$/.exec(authorization ?? "");
    return !!match && same(match[1] as string, this.cliToken);
  }
}
