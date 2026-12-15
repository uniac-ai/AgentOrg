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
const target = z.strictObject({ origin: z.string(), identity: opaque });
const deviceId = z.string().regex(/^[0-9a-f]{32}$/);
const resolution = z.strictObject({ state: z.enum(["pending", "active", "absent"]) });
const claims = {
  frontend: owner.extend({ identity: opaque, pending: opaque }),
  provider: actors.extend({ identity: opaque, pending: opaque }),
  desktop: actors.extend({ identity: opaque, pending: opaque, session: opaque }),
};

export class PairingError extends Error {
  constructor() {
    super("Could not pair with the coordinator.");
  }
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
) {
  signal?.throwIfAborted();
  const { coordinator: origin, mode } = config;
  const role = mode === "connect" ? "desktop" : mode;
  const post = async <S extends z.ZodType>(path: string, body: object, schema: S) => {
    try {
      signal?.throwIfAborted();
      const json = JSON.stringify(body);
      if (Buffer.byteLength(json) > 2048) throw new PairingError();
      const limit = AbortSignal.timeout(15_000);
      const reply = await request(`${origin}/provider/${path}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        redirect: "error",
        cache: "no-store",
        signal: signal ? AbortSignal.any([signal, limit]) : limit,
        body: json,
      });
      signal?.throwIfAborted();
      if (!reply.ok || reply.redirected) throw new PairingError();
      const data = await reply.json();
      signal?.throwIfAborted();
      return z.parse(schema, data);
    } catch {
      throw new PairingError();
    }
  };
  const authenticate = async (identity: string) => {
    const nonce = randomBytes(32).toString("base64url");
    const { signature } = await post("identity", { nonce }, z.strictObject({ signature: opaque }));
    if (
      !verify(
        null,
        Buffer.from(JSON.stringify([origin, nonce])),
        publicKey(identity),
        Buffer.from(signature, "base64url"),
      )
    )
      throw new PairingError();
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
      return saved.identity;
    };
    async function recover(id: string) {
      signal?.throwIfAborted();
      const folder = privateFolder(join(dir, id));
      await authenticate(pinned(folder));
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
    let access: z.infer<typeof owner> | undefined;
    let pending: string | undefined;
    if (code === undefined) {
      if (!previous) throw new PairingError();
      device = previous;
      const kept = privateFolder(join(dir, device));
      identity = pinned(kept);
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
    }
    if (provider && provider.chatgpt.actorId === provider.executor.actorId)
      throw new PairingError();
    const root = join(dir, device);
    let ready: Promise<void> | undefined;
    const commit = async () => {
      signal?.throwIfAborted();
      if (!pending) return;
      try {
        writePrivate(join(root, "target"), { origin, identity });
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
    const open =
      access &&
      (async () => {
        if (!ready) throw new PairingError();
        await ready;
        // A detached page may outlive a coordinator that used this same loopback port.
        signal?.throwIfAborted();
        await authenticate(identity);
        signal?.throwIfAborted();
        return (await post("open", access, z.strictObject({ code: opaque }))).code;
      });
    return { root, provider, open, ready: () => (ready ??= commit()) };
  } catch {
    throw new PairingError();
  }
}
