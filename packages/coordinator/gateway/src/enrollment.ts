import { randomUUID } from "node:crypto";
import type { Hub } from "@agentorg/hub";
import { llmSession, PERSON, providerLogin } from "@agentorg/interfaces";
import { describeInterface } from "@agentorg/sdk";
import {
  type ComputerRecord,
  type Device,
  Devices,
  denied,
  hash,
  isToken,
  matchesMac,
  type Role,
  token,
} from "./devices.js";
import { type Computer, enrolledComputers } from "./enrolled-computer.js";
import type { SignIn } from "./signin.js";

export type { Role } from "./devices.js";
export type { Computer } from "./enrolled-computer.js";
export interface Placement {
  register(executor: string): Promise<void>;
  current(choice: { executor: string; revision: string }): boolean;
  assigned(agent: string): boolean;
  leaseExecutor(actor: string): string | undefined;
  ready(executor: string): Promise<boolean>;
}
type Actor = { actorId: string; credential: string };
type Claim = {
  identity: string;
  chatgpt?: Actor;
  executor?: Actor;
  computer?: Actor;
  session?: string;
  pending: string;
};
type Pair = { executor: string; chatgpt: string; computer?: ComputerRecord };
type Pending = {
  pair?: Pair & { id: string };
  policy?: Computer;
  records: Device[];
  expires: number;
  timer: NodeJS.Timeout;
  starting?: boolean;
};
const ttl = 120_000;
const maxPending = 16;
const plan = describeInterface(providerLogin);
const model = describeInterface(llmSession);

export function fields(input: unknown, ...keys: string[]): Record<string, unknown> {
  if (
    !input ||
    typeof input !== "object" ||
    Array.isArray(input) ||
    Object.keys(input).some((key) => !keys.includes(key))
  )
    throw denied();
  return input as Record<string, unknown>;
}

/** Enrollment is distinct from actor authentication. Returning actors never obtain fresh grants. */
export class Enrollment {
  readonly #hub: Hub;
  readonly #signIn: SignIn;
  readonly #placement: () => Placement | undefined;
  readonly #computer: () => Computer | undefined;
  readonly #revoked: (id: string) => void;
  readonly #devices: Devices;
  readonly #issued = new Map<string, { role: Role; expires: number }>();
  readonly #pending = new Map<string, Pending>();
  readonly #now: () => number;
  readonly #roots: ReturnType<typeof enrolledComputers>;
  readonly #stopRoots: () => void;

  static local(hub: Hub) {
    const active = (id: string) => hub.state.actor(id).state !== "closed";
    return Devices.local(hub.state.home, (row) => {
      if (row.role === "pending") return false;
      if (row.role === "provider") return active(row.executor) && active(row.chatgpt);
      if (row.role === "computer") return active(row.actorId);
      return true;
    });
  }

  constructor(
    hub: Hub,
    signIn: SignIn,
    origin: string | Devices,
    placement: () => Placement | undefined,
    revoked: (id: string) => void,
    now: () => number = Date.now,
    computer: () => Computer | undefined = () => undefined,
  ) {
    this.#hub = hub;
    this.#signIn = signIn;
    this.#placement = placement;
    this.#computer = computer;
    this.#revoked = revoked;
    this.#now = now;
    this.#devices = typeof origin === "string" ? new Devices(hub.state.home, origin) : origin;
    // Check identities before retiring any staged row. A family cannot double as an executor.
    this.#roots = enrolledComputers(hub, this.#devices, computer, this.admit, now);
    for (const item of this.#devices.providers()) {
      for (const id of [item.executor, item.chatgpt])
        if (hub.state.actor(id).package !== "external" || hub.state.actorRoot(id)) throw denied();
    }
    // Run before starting placement. A crash must not promote a partly registered executor.
    for (const record of this.#devices.providers()) {
      if (record.role !== "pending") continue;
      this.#retire(record);
      this.#devices.remove(record.id);
    }
    this.#stopRoots = this.#roots.watch();
  }

  // Revoke retires actors before removing the ledger entry. A failed write must not revive them.
  readonly #usable = ({ executor, chatgpt }: Pair) =>
    this.#hub.state.actor(executor).state !== "closed" &&
    this.#hub.state.actor(chatgpt).state !== "closed";

  /** Only this origin's pair can join. A lease also needs an assignment on a completed pair. */
  readonly admit = (actor: string, leased: boolean): boolean => {
    const root = this.#hub.state.actorRoot(actor);
    if (root) return !leased && this.#roots.allows(root, actor);
    const executor = leased ? this.#placement()?.leaseExecutor(actor) : undefined;
    return this.#devices.providers().some((row) => {
      if (row.origin !== this.#devices.origin) return false;
      if (leased) return row.role === "provider" && row.executor === executor && this.#usable(row);
      if ((actor !== row.executor && actor !== row.chatgpt) || !this.#usable(row)) return false;
      if (row.role === "provider") return true;
      for (const pending of this.#pending.values())
        if (pending.pair?.id === row.id) return pending.expires > this.#now();
      return false;
    });
  };

  invite(role: unknown) {
    if (
      role !== "desktop" &&
      role !== "frontend" &&
      role !== "provider" &&
      (role !== "desktop-computer" || !this.#computer())
    )
      throw denied();
    const code = token();
    this.#issued.set(hash(code), { role, expires: this.#now() + ttl });
    if (this.#issued.size > maxPending)
      this.#issued.delete(this.#issued.keys().next().value as string);
    return { origin: this.#devices.origin, code };
  }

  identify(input: unknown) {
    const { nonce, actorId } = fields(input, "nonce", "actorId");
    if (!isToken(nonce)) throw denied();
    if (actorId !== undefined) {
      if (typeof actorId !== "string") throw denied();
      this.#roots.challenge(actorId, nonce, this.#now() + ttl);
    }
    return { signature: this.#devices.proof(nonce) };
  }

  /** Only an explicit attempt after this exact channel's hello can register a reserved root. */
  activate(input: unknown) {
    const { actorId, credential, nonce } = fields(input, "actorId", "credential", "nonce");
    if (typeof actorId !== "string" || !isToken(credential) || !isToken(nonce)) throw denied();
    return this.#roots.activate(actorId, credential, nonce);
  }

  /** Only the holder of a fresh, role-specific invitation can obtain these initial identities. */
  claim(input: unknown): Claim {
    const {
      role,
      code,
      name: supplied,
      computer,
    } = fields(input, "code", "role", "name", "computer");
    const requested = supplied === undefined ? "Executor" : supplied;
    if (
      !isToken(code) ||
      typeof requested !== "string" ||
      !requested.trim() ||
      requested.length > 64 ||
      /[\p{Cc}\p{Cf}]/u.test(requested)
    )
      throw denied();
    const invitation = hash(code);
    const invite = this.#issued.get(invitation);
    this.#issued.delete(invitation);
    if (computer !== undefined && (role !== "desktop" || computer !== true)) throw denied();
    if (
      !invite ||
      (invite.role === "desktop-computer" ? !computer : invite.role !== role) ||
      invite.expires <= this.#now() ||
      role === "desktop-computer"
    )
      throw denied();
    const entitled = invite.role === "desktop-computer";
    const policy = entitled ? this.#computer() : undefined;
    if (entitled && !policy) throw denied();
    const { origin, identity } = this.#devices;
    if (this.#pending.size >= maxPending) throw denied();
    const reply: Claim = { identity, pending: token() };
    const activation = { digest: hash(reply.pending), role: invite.role };
    const records: Device[] = [];
    let name = requested;
    if (role !== "provider") {
      let id = randomUUID();
      if (role === "desktop" && computer === true && supplied === undefined) {
        name = this.#devices.macName(id);
      } else {
        // A supplied lookalike stays literal even if its random owner ID would match.
        while (matchesMac(id, name)) id = randomUUID();
      }
      reply.session = token();
      records.push({
        id,
        role: "owner",
        name: role === "desktop" ? name : "Frontend",
        origin,
        hash: hash(reply.session),
        activation,
      });
    }
    let pair: Pending["pair"];
    if (role !== "frontend") {
      const state = this.#hub.state;
      reply.chatgpt = state.createActor(PERSON, { name: "ChatGPT" });
      const chatgpt = reply.chatgpt.actorId;
      try {
        reply.executor = state.createActor(PERSON, { name });
        pair = { id: randomUUID(), executor: reply.executor.actorId, chatgpt };
        if (policy) {
          const id = randomUUID();
          reply.computer = this.#roots.issue(id, name, policy);
          pair.computer = { id, actorId: reply.computer.actorId };
          records.push({ ...pair.computer, name, origin, role: "computer", activation });
        }
        // A single pending entry lets a restart retire every actor before starting placement.
        this.#devices.stage({ ...pair, name, origin, role: "pending" });
        records.push({
          id: pair.id,
          executor: pair.executor,
          chatgpt,
          name,
          origin,
          role: "provider",
          activation,
        });
      } catch (error) {
        if (pair) this.#retire(pair);
        else state.closeActor(PERSON, chatgpt);
        throw error;
      }
    }

    const key = activation.digest;
    const timer = setTimeout(() => {
      try {
        this.#expire(key);
      } catch {
        // A durable pending actor pair remains for the next start.
      }
    }, ttl);
    timer.unref();
    this.#pending.set(key, { pair, records, policy, timer, expires: this.#now() + ttl });
    return reply;
  }

  #retire({ executor, chatgpt, computer }: Pair) {
    const { state } = this.#hub;
    try {
      if (state.actor(executor).state !== "closed") state.closeActor(PERSON, executor);
    } finally {
      try {
        if (state.actor(chatgpt).state !== "closed") state.closeActor(PERSON, chatgpt);
      } finally {
        if (computer) this.#roots.retire(computer);
      }
    }
  }

  #expire(id: string) {
    const pending = this.#pending.get(id);
    if (!pending) return;
    this.#pending.delete(id);
    clearTimeout(pending.timer);
    if (pending.pair) {
      this.#retire(pending.pair);
      this.#devices.remove(pending.pair.id);
    }
  }

  resolve(input: unknown) {
    const { pending } = fields(input, "pending");
    if (!isToken(pending)) throw denied();
    const key = hash(pending);
    const current = this.#pending.get(key);
    if (current && this.#now() < current.expires) return { state: "pending" };
    return { state: this.#devices.activated(key, this.#usable) ? "active" : "absent" };
  }

  async ready(input: unknown) {
    const { pending } = fields(input, "pending");
    if (!isToken(pending)) throw denied();
    const key = hash(pending);
    const attempt = this.#pending.get(key);
    if (!attempt || attempt.starting) throw denied();
    attempt.starting = true;
    const commit = () => {
      if (this.#pending.get(key) !== attempt || this.#now() >= attempt.expires) throw denied();
      const root = attempt.pair?.computer;
      if (root) this.#roots.dormant(root, attempt.policy);
      this.#devices.add(attempt.records, attempt.pair?.id);
      clearTimeout(attempt.timer);
      this.#pending.delete(key);
    };
    try {
      if (this.#now() >= attempt.expires) throw denied();
      if (attempt.pair) await this.#connect(attempt.pair, commit);
      else commit();
      return {};
    } catch {
      this.#expire(key);
      throw denied();
    }
  }

  async #connect({ executor, chatgpt }: Pair, commit: () => void) {
    const { state } = this.#hub;
    const placement = this.#placement();
    const compatible = (name: string, expected: typeof model) => {
      const actual = state.declaration(chatgpt, "export", name)?.iface;
      return actual?.id === expected.id && actual.hash === expected.hash;
    };
    if (
      !placement ||
      !this.#hub.connected(chatgpt) ||
      !this.#hub.connected(executor) ||
      !compatible("plan", plan) ||
      !compatible("session", model) ||
      state.binding(executor, "model")
    )
      throw denied();
    state.bind(PERSON, {
      consumer: executor,
      slot: "model",
      provider: chatgpt,
      export: "session",
    });
    const { slot } = state.expose(PERSON, { to: PERSON, provider: chatgpt, export: "plan" });
    // The same slot name can be exposed again during asynchronous discovery.
    let retired = false;
    const stop = state.onBindingsRemoved((removed) => {
      if (
        removed.some(
          (b) =>
            (b.consumer === PERSON && b.slot === slot) ||
            (b.consumer === executor && b.slot === "model"),
        )
      )
        retired = true;
    });
    try {
      await placement.register(executor);
      if (!(await placement.ready(executor))) throw denied();
      const binding = state.binding(executor, "model");
      const grant = state.binding(PERSON, slot);
      if (
        retired ||
        !this.#hub.connected(chatgpt) ||
        !this.#hub.connected(executor) ||
        !compatible("plan", plan) ||
        !compatible("session", model) ||
        binding?.provider !== chatgpt ||
        binding.export !== "session" ||
        binding.mismatched ||
        binding.exposed ||
        grant?.provider !== chatgpt ||
        grant.export !== "plan" ||
        !grant.exposed ||
        grant.mismatched
      )
        throw denied();
      commit();
    } finally {
      stop();
    }
  }

  active(id: string) {
    const device = this.#devices.get(id);
    return device?.role === "owner" && device.origin === this.#devices.origin;
  }

  open(input: unknown): { code: string; label?: string } {
    const { session, embedded } = fields(input, "session", "embedded");
    const device = isToken(session) && this.#devices.owner(session);
    if (!device || (embedded !== undefined && embedded !== true)) throw denied();
    const code = embedded
      ? this.#signIn.embeddedCode(this.#devices.origin, device.id)
      : this.#signIn.code(device.id);
    const role = device.activation?.role;
    if (
      embedded &&
      (role === "desktop" || role === "desktop-computer") &&
      matchesMac(device.id, device.name)
    )
      return { code, label: device.name };
    return { code };
  }

  retire(input: unknown) {
    const { code } = fields(input, "code");
    if (!isToken(code)) throw denied();
    this.#signIn.retireEmbedded(code);
    return {};
  }

  list() {
    return { devices: this.#devices.list(), ...(this.#computer() ? { computer: true } : {}) };
  }

  revoke(input: unknown) {
    const { id } = fields(input, "id");
    const record = typeof id === "string" && this.#devices.get(id);
    if (!record || record.role === "pending") throw denied();
    if (record.role === "provider") this.#retire(record);
    if (record.role === "computer") this.#roots.retire(record);
    this.#devices.remove(record.id);
    if (record.role === "owner") {
      this.#signIn.retireView(record.id);
      this.#revoked(record.id);
    }
    return {};
  }

  close() {
    this.#stopRoots();
    this.#issued.clear();
    for (const id of this.#pending.keys()) {
      try {
        this.#expire(id);
      } catch {
        // Keep the record for recovery and still close all the other sessions.
      }
    }
  }
}
