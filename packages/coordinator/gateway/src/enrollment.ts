import { randomUUID } from "node:crypto";
import type { Hub } from "@agentorg/hub";
import { llmSession, PERSON, providerLogin } from "@agentorg/interfaces";
import { describeInterface } from "@agentorg/sdk";
import { type Device, Devices, denied, hash, isToken, type Role, token } from "./devices.js";
import type { SignIn } from "./signin.js";

export type { Role } from "./devices.js";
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
  session?: string;
  pending: string;
};
type Pair = { executor: string; chatgpt: string };
type Pending = {
  pair?: Pair & { id: string };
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
  readonly #revoked: (id: string) => void;
  readonly #devices: Devices;
  readonly #issued = new Map<string, { role: Role; expires: number }>();
  readonly #pending = new Map<string, Pending>();
  readonly #now: () => number;

  constructor(
    hub: Hub,
    signIn: SignIn,
    origin: string,
    placement: () => Placement | undefined,
    revoked: (id: string) => void,
    now: () => number = Date.now,
  ) {
    this.#hub = hub;
    this.#signIn = signIn;
    this.#placement = placement;
    this.#revoked = revoked;
    this.#now = now;
    this.#devices = new Devices(hub.state.home, origin);
    for (const item of this.#devices.providers()) {
      for (const id of [item.executor, item.chatgpt])
        if (hub.state.actor(id).package !== "external") throw denied();
    }
    // Run before starting placement. A crash must not promote a partly registered executor.
    for (const record of this.#devices.providers()) {
      if (record.role !== "pending") continue;
      this.#retire(record);
      this.#devices.remove(record.id);
    }
  }

  // Revoke retires actors before removing the ledger entry. A failed write must not revive them.
  readonly #usable = ({ executor, chatgpt }: Pair) =>
    this.#hub.state.actor(executor).state !== "closed" &&
    this.#hub.state.actor(chatgpt).state !== "closed";

  /** Only this origin's pair can join. A lease also needs an assignment on a completed pair. */
  readonly admit = (actor: string, leased: boolean) => {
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
    if (role !== "desktop" && role !== "frontend" && role !== "provider") throw denied();
    const code = token();
    this.#issued.set(hash(code), { role, expires: this.#now() + ttl });
    if (this.#issued.size > maxPending)
      this.#issued.delete(this.#issued.keys().next().value as string);
    return { origin: this.#devices.origin, code };
  }

  identify(input: unknown) {
    const { nonce } = fields(input, "nonce");
    if (!isToken(nonce)) throw denied();
    return { signature: this.#devices.proof(nonce) };
  }

  /** Only the holder of a fresh, role-specific invitation can obtain these initial identities. */
  claim(input: unknown): Claim {
    const { role, code, name = "Executor" } = fields(input, "code", "role", "name");
    if (
      !isToken(code) ||
      typeof name !== "string" ||
      !name.trim() ||
      name.length > 64 ||
      /[\p{Cc}\p{Cf}]/u.test(name)
    )
      throw denied();
    const invitation = hash(code);
    const invite = this.#issued.get(invitation);
    this.#issued.delete(invitation);
    if (!invite || invite.role !== role || invite.expires <= this.#now()) throw denied();
    const { origin, identity } = this.#devices;
    if (this.#pending.size >= maxPending) throw denied();
    const reply: Claim = { identity, pending: token() };
    const activation = { digest: hash(reply.pending), role: invite.role };
    const records: Device[] = [];
    if (role !== "provider") {
      reply.session = token();
      records.push({
        id: randomUUID(),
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
        // The only durable pre-activation entry allows a restart to close both actors.
        this.#devices.add([{ ...pair, name, origin, role: "pending" }]);
        records.push({ ...pair, name, origin, role: "provider", activation });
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
    this.#pending.set(key, { pair, records, timer, expires: this.#now() + ttl });
    return reply;
  }

  #retire({ executor, chatgpt }: Pair) {
    const { state } = this.#hub;
    try {
      if (state.actor(executor).state !== "closed") state.closeActor(PERSON, executor);
    } finally {
      if (state.actor(chatgpt).state !== "closed") state.closeActor(PERSON, chatgpt);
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

  open(input: unknown) {
    const { session } = fields(input, "session");
    const device = isToken(session) && this.#devices.owner(session);
    if (!device) throw denied();
    return { code: this.#signIn.code(device.id) };
  }

  list() {
    return { devices: this.#devices.list() };
  }

  revoke(input: unknown) {
    const { id } = fields(input, "id");
    const record = typeof id === "string" && this.#devices.get(id);
    if (!record || record.role === "pending") throw denied();
    if (record.role === "provider") this.#retire(record);
    this.#devices.remove(record.id);
    if (record.role === "owner") this.#revoked(record.id);
    return {};
  }

  close() {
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
