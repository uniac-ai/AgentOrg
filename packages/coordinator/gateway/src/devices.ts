import {
  createHash,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  randomBytes,
  randomUUID,
  sign,
  verify,
} from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { Refused } from "@agentorg/sdk";

export const token = () => randomBytes(32).toString("base64url");
export const hash = (text: string) => createHash("sha256").update(text).digest("base64url");
export const denied = () => new Refused("forbidden", "Device pairing is unavailable.");
export const isToken = (value: unknown): value is string =>
  typeof value === "string" && /^[A-Za-z0-9_-]{43}$/.test(value);

export type Role = "desktop" | "desktop-computer" | "frontend" | "provider";
export type ComputerRecord = { id: string; actorId: string };
type Activation = { digest: string; role: Role };
export type Device = { id: string; name: string; origin: string; activation?: Activation } & (
  | { role: "owner"; hash: string }
  | { role: "provider"; executor: string; chatgpt: string }
  | { role: "pending"; executor: string; chatgpt: string; computer?: ComputerRecord; proof: string }
  | { role: "computer"; actorId: string }
);

function read(path: string, desktop: boolean): string | undefined {
  try {
    if (!desktop) return readFileSync(path, "utf8");
    const file = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const info = fstatSync(file);
      if (
        !info.isFile() ||
        info.nlink !== 1 ||
        info.uid !== process.getuid?.() ||
        info.mode & 0o077
      )
        throw denied();
      return readFileSync(file, "utf8");
    } finally {
      closeSync(file);
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return undefined;
  }
}

const actorId = (id: unknown): id is string =>
  typeof id === "string" && /^act_[a-f0-9]{16}$/.test(id);
const deviceId = (id: unknown): id is string =>
  typeof id === "string" &&
  /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(id);

// Only the public device row contributes to the label. Its saved spelling survives
// independently of provider and computer revocation, even if a shorter prefix frees up.
const macPrefix = "Mac · ";
const shortest = macPrefix.length + 6;
const macLabel = (id: string) => macPrefix + id.replaceAll("-", "").toUpperCase();
export const matchesMac = (id: string, name: string) =>
  name.length >= shortest && macLabel(id).startsWith(name);

function validDevice(item: unknown): item is Device {
  if (!item || typeof item !== "object" || Array.isArray(item)) return false;
  const row = item as Record<string, unknown>;
  const { id, name, role, origin, hash, executor, chatgpt, activation, computer } = row;
  if (
    !deviceId(id) ||
    typeof name !== "string" ||
    !name.trim() ||
    name.length > 64 ||
    /[\p{Cc}\p{Cf}]/u.test(name) ||
    typeof origin !== "string" ||
    URL.parse(origin)?.origin !== origin ||
    origin.endsWith(":0") ||
    !(origin.startsWith("https://") || /^http:\/\/127\.0\.0\.1:[1-9]\d*$/.test(origin))
  )
    return false;
  if (activation !== undefined) {
    if (!activation || typeof activation !== "object" || Array.isArray(activation)) return false;
    const a = activation as Record<string, unknown>;
    if (
      role === "pending" ||
      !isToken(a.digest) ||
      Object.keys(a).length !== 2 ||
      (a.role !== "desktop-computer" &&
        (role === "computer" ||
          (a.role !== "desktop" && a.role !== (role === "owner" ? "frontend" : "provider"))))
    )
      return false;
  }
  const count = Object.keys(item).length - (activation ? 1 : 0);
  if (role === "owner") return count === 5 && isToken(hash);
  if (role === "computer") return count === 5 && !!activation && actorId(row.actorId);
  if (computer !== undefined) {
    if (role !== "pending" || !computer || typeof computer !== "object") return false;
    const root = computer as Record<string, unknown>;
    if (Object.keys(root).length !== 2 || !deviceId(root.id) || !actorId(root.actorId))
      return false;
  }
  return (
    (role === "provider" || role === "pending") &&
    (role !== "pending" || (typeof row.proof === "string" && /^[\w-]{86}$/.test(row.proof))) &&
    count === (role === "pending" ? (computer ? 8 : 7) : 6) &&
    actorId(chatgpt) &&
    actorId(executor) &&
    chatgpt !== executor
  );
}

function records(rows: unknown): Device[] {
  if (!Array.isArray(rows) || !rows.every(validDevice)) throw denied();
  const ids = rows.flatMap((row) => {
    if (row.role === "owner") return [row.id, row.hash];
    if (row.role === "computer") return [row.id, row.actorId];
    const group = [row.id, row.chatgpt, row.executor];
    if (row.role === "pending" && row.computer) group.push(row.computer.id, row.computer.actorId);
    return group;
  });
  if (new Set(ids).size !== ids.length) throw denied();
  return rows;
}

type Pending = Omit<Extract<Device, { role: "pending" }>, "proof">;

// A staged set can be retired after a crash. Bind every actor and its role to this
// enrollment before trusting the record to close anything. This is distinct from identity proofs.
function staged({ id, origin, executor, chatgpt, computer }: Pending) {
  return Buffer.from(
    JSON.stringify(["pending", origin, id, executor, chatgpt, computer?.id, computer?.actorId]),
  );
}

function load(home: string, desktop: boolean) {
  const rows = records(JSON.parse(read(join(home, "devices.json"), desktop) ?? "[]"));
  const saved = read(join(home, "pairing-key"), desktop);
  if (saved === undefined && rows.length) throw denied();
  const key = saved === undefined ? undefined : createPrivateKey(saved);
  if (desktop && key && key.asymmetricKeyType !== "ed25519") throw denied();
  for (const row of rows)
    if (
      row.role === "pending" &&
      (!key || !verify(null, staged(row), key, Buffer.from(row.proof, "base64url")))
    )
      throw denied();
  return { rows, key };
}

/** Check existing enrollment before opening the Hub. Live enrollment reads it again. */
export function validateEnrollment(home: string, desktop: boolean): void {
  load(home, desktop);
}

/** The coordinator proves continuity without receiving a returning device's bearer. */
export class Devices {
  readonly #path: string;
  readonly #key;
  readonly identity: string;
  readonly origin: string;
  #records: Device[];

  /** Resolve the one enrolled local origin before listening. Use the same verified snapshot
   * to open enrollment, including the existing coordinator identity. */
  static local(home: string, active: (row: Device) => boolean) {
    const saved = load(home, true);
    let required: string | undefined;
    for (const row of saved.rows) {
      const url = new URL(row.origin);
      if (
        url.protocol !== "http:" ||
        url.hostname !== "127.0.0.1" ||
        Number(url.port) < 1024 ||
        url.port === "7731"
      )
        throw denied();
      if (!active(row)) continue;
      if (required && row.origin !== required) throw denied();
      required = row.origin;
    }
    return {
      port: required ? Number(new URL(required).port) : undefined,
      open(origin: string) {
        if (required && origin !== required) throw denied();
        return new Devices(home, origin, saved);
      },
    };
  }

  constructor(home: string, origin: string, saved = load(home, false)) {
    this.origin = origin;
    this.#path = join(home, "devices.json");
    this.#records = saved.rows;
    const keyPath = join(home, "pairing-key");
    this.#key = saved.key ?? generateKeyPairSync("ed25519").privateKey;
    if (!saved.key)
      writeFileSync(keyPath, this.#key.export({ type: "pkcs8", format: "pem" }), {
        flag: "wx",
        mode: 0o600,
      });
    this.identity = createPublicKey(this.#key)
      .export({ type: "spki", format: "der" })
      .toString("base64url");
  }

  proof(nonce: string) {
    const challenge = Buffer.from(JSON.stringify([this.origin, nonce]));
    return sign(null, challenge, this.#key).toString("base64url");
  }

  stage(row: Pending) {
    this.add([{ ...row, proof: sign(null, staged(row), this.#key).toString("base64url") }]);
  }

  macName(id: string) {
    // Pending providers reserve their name before asynchronous registration begins.
    const used = new Set(this.#records.map((row) => row.name));
    const label = macLabel(id);
    for (let end = shortest; end <= label.length; end++) {
      const name = label.slice(0, end);
      if (!used.has(name)) return name;
    }
    throw denied();
  }

  list() {
    return this.#records
      .filter((item) => item.role !== "pending")
      .map(({ id, name, role }) => ({ id, name, role }));
  }

  providers() {
    return this.#records.filter((item) => item.role === "provider" || item.role === "pending");
  }

  computers() {
    return this.#records.filter((item) => item.role === "computer");
  }

  /** A lost final response can be checked without reissuing or reactivating any device. */
  activated(digest: string, usable: (pair: Extract<Device, { executor: string }>) => boolean) {
    const rows = this.#records.filter(
      (item) => item.origin === this.origin && item.activation?.digest === digest,
    );
    const role = rows[0]?.activation?.role;
    return (
      !!role &&
      rows.every((row) => row.activation?.role === role) &&
      rows.some((row) => row.role === "owner") === (role !== "provider") &&
      rows.some((row) => row.role === "provider") === (role !== "frontend") &&
      // Only the owner and execution pair complete chat. A revoked computer stays revoked.
      rows.every((row) => row.role === "owner" || row.role === "computer" || usable(row))
    );
  }

  owner(session: string) {
    const fingerprint = hash(session);
    return this.#records.find(
      (item) => item.role === "owner" && item.origin === this.origin && item.hash === fingerprint,
    );
  }

  get(id: string) {
    return this.#records.find((item) => item.id === id);
  }

  #commit(next: Device[]) {
    records(next);
    const tmp = `${this.#path}.${randomUUID()}`;
    try {
      writeFileSync(tmp, JSON.stringify(next), { mode: 0o600, flag: "wx", flush: true });
      renameSync(tmp, this.#path);
      this.#records = next;
    } finally {
      rmSync(tmp, { force: true });
    }
  }

  add(records: Device[], pending?: string) {
    if (pending && this.get(pending)?.role !== "pending") throw denied();
    this.#commit([...this.#records.filter((row) => row.id !== pending), ...records]);
  }

  remove(id: string) {
    this.#commit(this.#records.filter((item) => item.id !== id));
  }
}
