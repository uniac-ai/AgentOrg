import {
  createHash,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  randomBytes,
  randomUUID,
  sign,
} from "node:crypto";
import { readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Refused } from "@agentorg/sdk";

export const token = () => randomBytes(32).toString("base64url");
export const hash = (text: string) => createHash("sha256").update(text).digest("base64url");
export const denied = () => new Refused("forbidden", "Device pairing is unavailable.");
export const isToken = (value: unknown): value is string =>
  typeof value === "string" && /^[A-Za-z0-9_-]{43}$/.test(value);

export type Role = "desktop" | "frontend" | "provider";
type Activation = { digest: string; role: Role };
export type Device = { id: string; name: string; origin: string; activation?: Activation } & (
  | { role: "owner"; hash: string }
  | { role: "provider" | "pending"; executor: string; chatgpt: string }
);

function read(path: string): string | undefined {
  try {
    return readFileSync(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return undefined;
  }
}

const actorId = (id: unknown): id is string =>
  typeof id === "string" && /^act_[a-f0-9]{16}$/.test(id);

function validDevice(item: unknown): item is Device {
  if (!item || typeof item !== "object" || Array.isArray(item)) return false;
  const { id, name, role, origin, hash, executor, chatgpt, activation } = item as Record<
    string,
    unknown
  >;
  if (
    typeof id !== "string" ||
    !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(id) ||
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
      (a.role !== "desktop" && a.role !== (role === "owner" ? "frontend" : "provider"))
    )
      return false;
  }
  const count = Object.keys(item).length - (activation ? 1 : 0);
  if (role === "owner") return count === 5 && isToken(hash);
  return (
    (role === "provider" || role === "pending") &&
    count === 6 &&
    actorId(chatgpt) &&
    actorId(executor) &&
    chatgpt !== executor
  );
}

function records(text: string): Device[] {
  const rows: unknown = JSON.parse(text);
  if (!Array.isArray(rows) || !rows.every(validDevice)) throw denied();
  const ids = rows.flatMap((row) =>
    row.role !== "owner" ? [row.id, row.chatgpt, row.executor] : [row.id, row.hash],
  );
  if (new Set(ids).size !== ids.length) throw denied();
  return rows;
}

/** The coordinator proves continuity without receiving a returning device's bearer. */
export class Devices {
  readonly #path: string;
  readonly #key;
  readonly identity: string;
  readonly origin: string;
  #records: Device[];

  constructor(home: string, origin: string) {
    this.origin = origin;
    this.#path = join(home, "devices.json");
    this.#records = records(read(this.#path) ?? "[]");
    const keyPath = join(home, "pairing-key");
    const saved = read(keyPath);
    if (saved === undefined && this.#records.length) throw denied();
    this.#key =
      saved === undefined ? generateKeyPairSync("ed25519").privateKey : createPrivateKey(saved);
    if (saved === undefined)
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

  list() {
    return this.#records
      .filter((item) => item.role !== "pending")
      .map(({ id, name, role }) => ({ id, name, role }));
  }

  providers() {
    return this.#records.filter((item) => item.role !== "owner");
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
      rows.every((row) => row.role === "owner" || usable(row))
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

  #commit(records: Device[]) {
    if (!records.every(validDevice)) throw denied();
    const tmp = `${this.#path}.${randomUUID()}`;
    try {
      writeFileSync(tmp, JSON.stringify(records), { mode: 0o600, flag: "wx", flush: true });
      renameSync(tmp, this.#path);
      this.#records = records;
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
