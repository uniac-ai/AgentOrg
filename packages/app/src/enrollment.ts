// Only the host has this client. The page never sees device credentials or pairing requests.
import { createHash, createPublicKey, randomBytes, verify } from "node:crypto";
import {
  closeSync,
  constants,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import type { DistributionConfig } from "./config.ts";

type Remote = Extract<DistributionConfig, { coordinator: string }>;
const opaque = z.string().min(1).max(1024);
const actor = z.strictObject({ actorId: opaque, credential: opaque });
const actors = z.strictObject({ chatgpt: actor, executor: actor });
const owner = z.strictObject({ session: opaque });
const ticket = z.strictObject({ code: opaque });
// Keep a validated code for retirement before checking the rest of the embedded reply.
const embeddedReply = z.looseObject(ticket.shape);
const presentation = z.strictObject({
  label: z
    .string()
    .regex(/^Mac · [0-9A-F]{6,32}$/)
    .optional(),
});
// Validate the optional reservation separately. A damaged computer record cannot
// revoke a still-valid owner or executor, or turn an older pair into a new grant.
const target = z.strictObject({
  origin: z.string(),
  identity: opaque,
  computer: z.unknown().optional(),
});
const deviceId = z.string().regex(/^[0-9a-f]{32}$/);
const resolution = z.strictObject({ state: z.enum(["pending", "active", "absent"]) });
const claims = {
  frontend: owner.extend({ identity: opaque, pending: opaque }),
  provider: actors.extend({ identity: opaque, pending: opaque }),
  desktop: actors.extend({
    identity: opaque,
    pending: opaque,
    session: opaque,
    computer: actor.optional(),
  }),
};

export class PairingError extends Error {
  constructor() {
    super("Could not pair with the coordinator.");
  }
}

// One native window per child. Even a reply that arrives during shutdown must be
// retired, but it must never be handed to a closing view.
function embeddedView(
  issue: () => Promise<z.infer<typeof embeddedReply>>,
  retire: (code: string) => Promise<void>,
  signal?: AbortSignal,
) {
  let opening: ReturnType<typeof issue> | undefined;
  let closing: Promise<void> | undefined;
  async function close() {
    const reply = await opening?.catch(() => undefined);
    if (reply) await retire(reply.code);
  }
  return {
    async open(): Promise<Readonly<{ code: string; label?: string }>> {
      if (opening || closing) throw new PairingError();
      signal?.throwIfAborted();
      opening = issue();
      const { code, ...fields } = await opening;
      signal?.throwIfAborted();
      if (closing) throw new PairingError();
      const parsed = presentation.safeParse(fields);
      if (!parsed.success) throw new PairingError();
      return Object.freeze({ code, ...parsed.data });
    },
    close: () => (closing ??= close()),
  };
}

/** The exchange and module load can both finish after the host has quit. */
export async function openDashboard(
  signal: AbortSignal,
  address: () => string | Promise<string>,
  load = () => import("@agentorg/person-cli/browser"),
) {
  if (signal.aborted) return false;
  const url = await address();
  if (signal.aborted) return false;
  const { openBrowser } = await load();
  if (signal.aborted) return false;
  return openBrowser(url, signal);
}

/** Each device keeps its own private state, including across restarts. */
export function privateFolder(folder: string) {
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  const file = lstatSync(folder);
  if (!file.isDirectory() || (file.mode & 0o077) !== 0) throw new PairingError();
  return folder;
}

function readPrivate(path: string) {
  const stat = lstatSync(path);
  if (!stat.isFile() || stat.nlink !== 1 || (stat.mode & 0o077) !== 0 || stat.size > 8192)
    throw new PairingError();
  return JSON.parse(readFileSync(path, "utf8"));
}

function writePrivate(path: string, record: unknown) {
  const fd = openSync(
    path,
    constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_SYNC,
    0o600,
  );
  try {
    writeFileSync(fd, JSON.stringify(record));
  } finally {
    closeSync(fd);
  }
}

function flushFolder(folder: string) {
  const fd = openSync(folder, "r");
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

// Keep the existing current file format. A nonempty directory rename reserves exactly
// one complete selection. Moving its ID-named file cannot consume a later attempt.
function selections(dir: string) {
  const current = join(dir, "current");
  const staged = join(dir, "prepared");
  const exists = (path: string) => lstatSync(path, { throwIfNoEntry: false });
  const selected = () => exists(current) && deviceId.parse(readPrivate(current));
  function candidate() {
    if (!exists(staged)) return;
    const names = readdirSync(privateFolder(staged));
    if (!names.length) return;
    const id = deviceId.parse(names[0]);
    if (names.length !== 1 || readPrivate(join(staged, id)) !== id) throw new PairingError();
    return id;
  }
  function finish(id: string, active: boolean) {
    const file = join(staged, id);
    if (active) renameSync(file, current);
    else unlinkSync(file);
    flushFolder(staged);
    flushFolder(dir);
    // A crash after selection can leave a private, resolve-only proof in this device.
    try {
      unlinkSync(join(dir, id, "pending"));
    } catch {}
  }
  function prepare(id: string, previous: string | undefined, pending: string) {
    const root = join(dir, id);
    writePrivate(join(root, "pending"), pending);
    const next = privateFolder(join(root, "select"));
    writePrivate(join(next, id), id);
    flushFolder(next);
    flushFolder(root);
    renameSync(next, staged);
    flushFolder(dir);
    if (selected() !== previous) {
      finish(id, false);
      throw new PairingError();
    }
  }
  return { selected, candidate, prepare, finish };
}

function publicKey(identity: string) {
  const key = createPublicKey({
    key: Buffer.from(identity, "base64url"),
    format: "der",
    type: "spki",
  });
  if (
    key.asymmetricKeyType !== "ed25519" ||
    key.export({ type: "spki", format: "der" }).toString("base64url") !== identity
  )
    throw new PairingError();
  return key;
}

/** A fresh grant is committed only after both provider actors have joined the coordinator. */
export async function pair(
  config: Remote,
  code?: string,
  request: typeof fetch = fetch,
  signal?: AbortSignal,
  support?: { computer: true },
) {
  signal?.throwIfAborted();
  const { coordinator: origin, mode } = config;
  const role = mode === "connect" ? "desktop" : mode;
  const capable = role === "desktop" && support?.computer === true;
  const post = async <S extends z.ZodType>(
    path: string,
    body: object,
    schema: S,
    scope = signal,
  ) => {
    try {
      scope?.throwIfAborted();
      const json = JSON.stringify(body);
      if (Buffer.byteLength(json) > 2048) throw new PairingError();
      const limit = AbortSignal.timeout(15_000);
      const reply = await request(`${origin}/provider/${path}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        redirect: "error",
        cache: "no-store",
        signal: scope ? AbortSignal.any([scope, limit]) : limit,
        body: json,
      });
      scope?.throwIfAborted();
      if (!reply.ok || reply.redirected) throw new PairingError();
      const data = await reply.json();
      scope?.throwIfAborted();
      return z.parse(schema, data);
    } catch {
      throw new PairingError();
    }
  };
  const authenticate = async (identity: string, scope = signal, actorId?: string) => {
    const nonce = randomBytes(32).toString("base64url");
    const { signature } = await post(
      "identity",
      { nonce, actorId },
      z.strictObject({ signature: opaque }),
      scope,
    );
    if (
      !verify(
        null,
        Buffer.from(JSON.stringify([origin, nonce])),
        publicKey(identity),
        Buffer.from(signature, "base64url"),
      )
    )
      throw new PairingError();
    return nonce;
  };
  try {
    const id = createHash("sha256").update(origin).digest("hex");
    const parent = join(config.home, role);
    const dir = join(parent, id);
    if (code === undefined ? !lstatSync(dir, { throwIfNoEntry: false }) : !code)
      throw new PairingError();
    privateFolder(parent);
    privateFolder(dir);
    const store = selections(dir);
    const pinned = (root: string) => {
      const saved = target.parse(readPrivate(join(root, "target")));
      if (saved.origin !== origin) throw new PairingError();
      return saved;
    };
    async function recover(id: string) {
      signal?.throwIfAborted();
      const folder = privateFolder(join(dir, id));
      await authenticate(pinned(folder).identity);
      signal?.throwIfAborted();
      const pending = opaque.parse(readPrivate(join(folder, "pending")));
      const { state } = await post("resolve", { pending }, resolution);
      signal?.throwIfAborted();
      if (state === "pending") throw new PairingError();
      const active = state === "active";
      store.finish(id, active);
      return active;
    }
    const staged = store.candidate();
    // A retry may still supply a code after a reply was lost. Complete the proven device once.
    if (staged && (await recover(staged))) code = undefined;
    signal?.throwIfAborted();
    const previous = store.selected();
    let device: string;
    let identity: string;
    let provider: z.infer<typeof actors> | undefined;
    let computer: z.infer<typeof actor> | undefined;
    let reservation: unknown;
    let access: z.infer<typeof owner> | undefined;
    let pending: string | undefined;
    if (code === undefined) {
      if (!previous) throw new PairingError();
      device = previous;
      const kept = privateFolder(join(dir, device));
      const saved = pinned(kept);
      identity = saved.identity;
      reservation = saved.computer;
      await authenticate(identity);
      signal?.throwIfAborted();
      if (role !== "frontend")
        provider = actors.parse(readPrivate(join(privateFolder(join(kept, "provider")), "actors")));
      if (role !== "provider")
        access = owner.parse(readPrivate(join(privateFolder(join(kept, "owner")), "access")));
    } else {
      const issued = await post(
        "enroll",
        {
          role,
          code,
          ...(capable && { computer: true }),
          ...("name" in config && config.name ? { name: config.name } : {}),
        },
        claims[role],
      );
      signal?.throwIfAborted();
      identity = issued.identity;
      publicKey(identity);
      device = randomBytes(16).toString("hex");
      mkdirSync(join(dir, device), { mode: 0o700 });
      if ("session" in issued) access = { session: issued.session };
      pending = issued.pending;
      if ("chatgpt" in issued) {
        provider = { chatgpt: issued.chatgpt, executor: issued.executor };
      }
      if ("computer" in issued && issued.computer) {
        if (!capable) throw new PairingError();
        computer = issued.computer;
        reservation = computer.actorId;
        if (reservation === provider?.chatgpt.actorId || reservation === provider?.executor.actorId)
          throw new PairingError();
      }
    }
    if (provider && provider.chatgpt.actorId === provider.executor.actorId)
      throw new PairingError();
    const root = join(dir, device);
    let ready: Promise<void> | undefined;
    const commit = async () => {
      signal?.throwIfAborted();
      if (!pending) return;
      try {
        writePrivate(join(root, "target"), { origin, identity, computer: reservation });
        if (computer) {
          const folder = privateFolder(join(root, "computer"));
          writePrivate(join(folder, "actor"), computer);
          flushFolder(folder);
        }
        if (access) writePrivate(join(privateFolder(join(root, "owner")), "access"), access);
        if (provider) writePrivate(join(privateFolder(join(root, "provider")), "actors"), provider);
        if (access) flushFolder(join(root, "owner"));
        if (provider) flushFolder(join(root, "provider"));
        store.prepare(device, previous, pending);
        try {
          await post("ready", { pending }, z.strictObject({}));
        } catch {
          // Cancellation after dispatch is ambiguous. Leave the prepared selection untouched.
          signal?.throwIfAborted();
          if (await recover(device)) return;
          throw new PairingError();
        }
        signal?.throwIfAborted();
        store.finish(device, true);
      } catch {
        throw new PairingError();
      }
    };
    async function issue(embedded: boolean) {
      if (!access || !ready) throw new PairingError();
      await ready;
      // A detached page may outlive a coordinator that used this same loopback port.
      signal?.throwIfAborted();
      await authenticate(identity);
      signal?.throwIfAborted();
      // Once dispatched, briefly allow the reply to finish so close can retire it.
      return post(
        "open",
        embedded ? { ...access, embedded: true } : access,
        embedded ? embeddedReply : ticket,
        embedded ? AbortSignal.timeout(3000) : signal,
      );
    }
    async function retire(code: string) {
      const cleanup = AbortSignal.timeout(2000);
      await authenticate(identity, cleanup);
      await post("retire", { code }, z.strictObject({}), cleanup);
    }
    // Read the independent actor only after a deliberate native On. Verify the
    // coordinator before hello, then bind one challenge to that live channel.
    async function prepareComputer(attempt: AbortSignal) {
      if (!ready) throw new PairingError();
      await ready;
      const scope = signal ? AbortSignal.any([signal, attempt]) : attempt;
      const current = () => {
        scope.throwIfAborted();
        const saved = pinned(root);
        if (
          store.selected() !== device ||
          saved.identity !== identity ||
          saved.computer !== reservation
        )
          throw new PairingError();
      };
      current();
      await authenticate(identity, scope);
      current();
      const folder = join(root, "computer");
      const stat = lstatSync(folder);
      if (!stat.isDirectory() || stat.mode & 0o077 || stat.uid !== process.getuid?.())
        throw new PairingError();
      const key = actor.parse(readPrivate(join(folder, "actor")));
      if (
        key.actorId !== reservation ||
        key.actorId === provider?.chatgpt.actorId ||
        key.actorId === provider?.executor.actorId
      )
        throw new PairingError();
      let used = false;
      return {
        ...key,
        hubUrl: `${origin.replace(/^http/, "ws")}/provider/hub`,
        async register() {
          if (used) throw new PairingError();
          used = true;
          current();
          const nonce = await authenticate(identity, scope, key.actorId);
          current();
          const result = await post(
            "computer",
            { ...key, nonce },
            z.strictObject({ manager: opaque }),
            scope,
          );
          current();
          return result.manager;
        },
      };
    }
    return {
      root,
      provider,
      computer: capable && reservation !== undefined ? prepareComputer : undefined,
      open: access && (async () => (await issue(false)).code),
      embedded: role === "desktop" ? embeddedView(() => issue(true), retire, signal) : undefined,
      ready: () => (ready ??= commit()),
    };
  } catch {
    throw new PairingError();
  }
}
