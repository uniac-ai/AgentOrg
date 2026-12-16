import assert from "node:assert/strict";
import { createPublicKey, randomBytes, verify } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { Hub } from "@agentorg/hub";
import { llmSession, PERSON, providerLogin } from "@agentorg/interfaces";
import { describeInterface } from "@agentorg/sdk";
import { Devices } from "../src/devices.js";
import { Enrollment, type Placement } from "../src/enrollment.js";
import { SignIn } from "../src/signin.js";

function fixture(t: TestContext, placement?: Placement) {
  const home = mkdtempSync(join(tmpdir(), "pair-"));
  const hub = Hub.open(home);
  const origin = "https://coordinator.example";
  let time = 0;
  const signIn = new SignIn({ active: (id): boolean => enroll.active(id) });
  const enroll: Enrollment = new Enrollment(
    hub,
    signIn,
    origin,
    () => placement,
    () => {},
    () => time,
  );
  t.after(() => {
    enroll.close();
    hub.close();
    rmSync(home, { recursive: true, force: true });
  });
  return { enroll, signIn, hub, origin, expire: () => (time += 120_001) };
}

test("an invitation has one role, one use and a deadline", (t) => {
  const { enroll, expire, hub, origin } = fixture(t);
  const before = hub.state.actors().length;
  const invite = enroll.invite("frontend");
  assert.equal(invite.origin, origin);
  assert.throws(() => enroll.claim({ role: "desktop", code: invite.code }));
  const { code } = enroll.invite("frontend");
  const response = enroll.claim({ role: "frontend", code });
  assert.deepEqual(Object.keys(response).sort(), ["identity", "pending", "session"]);
  assert.throws(() => enroll.claim({ role: "frontend", code }));
  const expired = enroll.invite("provider");
  expire();
  assert.throws(() => enroll.claim({ role: "provider", code: expired.code }));
  assert.equal(hub.state.actors().length, before);
});

test("a staged frontend has no owner access and cannot activate after expiry", async (t) => {
  const { enroll, expire } = fixture(t);
  const { session, pending } = enroll.claim({
    role: "frontend",
    code: enroll.invite("frontend").code,
  });
  assert.throws(() => enroll.open({ session }));
  assert.deepEqual(enroll.resolve({ pending }), { state: "pending" });
  assert.deepEqual(enroll.list(), { devices: [] });
  expire();
  await assert.rejects(enroll.ready({ pending }));
  assert.deepEqual(enroll.resolve({ pending }), { state: "absent" });
  assert.throws(() => enroll.open({ session }));
});

test("a lost owner activation reply is recoverable without a second grant", async (t) => {
  const { enroll, signIn, origin, hub } = fixture(t);
  const { pending, session } = enroll.claim({
    role: "frontend",
    code: enroll.invite("frontend").code,
  });
  await enroll.ready({ pending });
  const restored = new Enrollment(
    hub,
    signIn,
    origin,
    () => undefined,
    () => {},
  );
  t.after(() => restored.close());
  assert.deepEqual(restored.resolve({ pending }), { state: "active" });
  await assert.rejects(restored.ready({ pending }));
  assert.ok(restored.open({ session }).code);
  const [owner] = restored.list().devices;
  assert.ok(owner && restored.list().devices.length === 1);
  restored.revoke({ id: owner.id });
  assert.deepEqual(restored.resolve({ pending }), { state: "absent" });
});

test("paired handoff retires only its embedded view, and revocation retires both kinds", async (t) => {
  const { enroll, signIn, origin } = fixture(t);
  const { pending, session } = enroll.claim({
    role: "frontend",
    code: enroll.invite("frontend").code,
  });
  await enroll.ready({ pending });
  const browser = signIn.redeem(enroll.open({ session }).code);
  const first = enroll.open({ session, embedded: true });
  const view = signIn.redeem(first.code, origin);
  assert.ok(signIn.isSession(view, origin));
  const second = enroll.open({ session, embedded: true });
  assert.ok(!signIn.isSession(view, origin));
  enroll.retire(first);
  const next = signIn.redeem(second.code, origin);
  assert.ok(signIn.isSession(next, origin));
  enroll.retire(second);
  assert.ok(!signIn.isSession(next, origin));
  assert.ok(signIn.isSession(browser));
  assert.throws(() => enroll.open({ session, embedded: "yes" }));
  const last = enroll.open({ session, embedded: true });
  const [owner] = enroll.list().devices;
  assert.ok(owner);
  enroll.revoke({ id: owner.id });
  assert.equal(signIn.redeem(last.code, origin), undefined);
  assert.ok(!signIn.isSession(browser));
});

test("activation spends the preparation once and leaves earlier grants intact", async (t) => {
  const { enroll } = fixture(t);
  const claim = () => enroll.claim({ role: "frontend", code: enroll.invite("frontend").code });
  const first = claim();
  await enroll.ready({ pending: first.pending });
  const next = claim();
  const begin = () => enroll.ready({ pending: next.pending });
  const results = await Promise.allSettled([begin(), begin()]);
  assert.equal(results.filter((one) => one.status === "fulfilled").length, 1);
  await assert.rejects(begin());
  for (const { session } of [first, next]) assert.ok(enroll.open({ session }).code);
  assert.equal(enroll.list().devices.length, 2);
});

test("a failed activation save preserves the previous owner and cannot be replayed", async (t) => {
  const { enroll } = fixture(t);
  const claim = () => enroll.claim({ role: "frontend", code: enroll.invite("frontend").code });
  const old = claim();
  await enroll.ready({ pending: old.pending });
  const { pending, session } = claim();
  const fault = t.mock.method(Devices.prototype, "add", () => {
    throw new Error("simulated device save failure");
  });
  await assert.rejects(enroll.ready({ pending }));
  fault.mock.restore();
  assert.throws(() => enroll.open({ session }));
  assert.deepEqual(enroll.resolve({ pending }), { state: "absent" });
  await assert.rejects(enroll.ready({ pending }));
  assert.ok(enroll.open({ session: old.session }).code);
  assert.equal(enroll.list().devices.length, 1);
});

function describePair(hub: Hub, chatgpt: string, executor: string) {
  const model = describeInterface(llmSession);
  hub.state.declareExternal(chatgpt, {
    slots: {},
    exports: { session: model, plan: describeInterface(providerLogin) },
  });
  hub.state.declareExternal(executor, { slots: { model }, exports: {} });
}

for (const role of ["provider", "desktop"] as const) {
  test(`a retired ${role} pair cannot resolve as active after a failed ledger save`, async (t) => {
    const { enroll, hub } = fixture(t, {
      current: () => true,
      assigned: () => false,
      leaseExecutor: () => executor?.actorId,
      ready: async () => true,
      register: async () => {},
    });
    const { pending, executor, chatgpt, session } = enroll.claim({
      role,
      code: enroll.invite(role).code,
    });
    assert.ok(executor && chatgpt);
    describePair(hub, chatgpt.actorId, executor.actorId);
    t.mock.method(hub, "connected", () => true);
    await enroll.ready({ pending });
    const provider = enroll.list().devices.find((d) => d.role === "provider");
    assert.ok(provider);
    assert.deepEqual(enroll.resolve({ pending }), { state: "active" });
    const failure = t.mock.method(Devices.prototype, "remove", () => {
      throw new Error("simulated device save failure");
    });
    assert.throws(() => enroll.revoke({ id: provider.id }), /simulated device save failure/);
    failure.mock.restore();
    assert.deepEqual(enroll.resolve({ pending }), { state: "absent" });
    assert.ok(!enroll.admit(executor.actorId, false) && !enroll.admit("agent", true));
    if (session) assert.ok(enroll.open({ session }).code);
    enroll.revoke({ id: provider.id });
    assert.ok(enroll.list().devices.every((record) => record.id !== provider.id));
  });
}

for (const drop of [false, true]) {
  test(
    drop
      ? "registration cannot finalize a retired plan grant"
      : "desktop provider and owner can be revoked separately",
    async (t) => {
      const leases = new Map<string, string>();
      const placement = {
        current: () => true,
        assigned: () => false,
        leaseExecutor: (actor: string) => leases.get(actor),
        ready: async () => true,
        register: async () => {
          if (!drop) return;
          const route = hub.state.bindings(PERSON).find((binding) => binding.export === "plan");
          assert.ok(route);
          hub.state.unexpose(PERSON, PERSON, route.slot);
          hub.state.expose(PERSON, {
            to: PERSON,
            provider: route.provider,
            export: "plan",
            as: route.slot,
          });
        },
      };
      const { enroll, hub, signIn } = fixture(t, placement);
      const { pending, chatgpt, executor, session } = enroll.claim({
        role: "desktop",
        code: enroll.invite("desktop").code,
      });
      assert.ok(chatgpt && executor);
      assert.throws(() => enroll.open({ session }));
      const pair = [chatgpt.actorId, executor.actorId];
      for (const actor of pair) assert.ok(enroll.admit(actor, false));
      assert.ok(!enroll.admit(PERSON, false));
      leases.set("agent", executor.actorId);
      leases.set("storage", executor.actorId);
      assert.ok(!enroll.admit("agent", true));
      describePair(hub, chatgpt.actorId, executor.actorId);
      t.mock.method(hub, "connected", () => true);
      if (drop) {
        await assert.rejects(enroll.ready({ pending }));
        assert.deepEqual(enroll.resolve({ pending }), { state: "absent" });
        assert.deepEqual(enroll.list(), { devices: [] });
        assert.throws(() => enroll.open({ session }));
      } else {
        await enroll.ready({ pending });
        assert.deepEqual(enroll.resolve({ pending }), { state: "active" });
        for (const actor of pair) assert.ok(enroll.admit(actor, false));
        assert.ok(enroll.admit("agent", true) && enroll.admit("storage", true));
        assert.ok(!enroll.admit("agent", false));
        leases.delete("storage");
        assert.ok(!enroll.admit("storage", true));
        const moved = new Enrollment(
          hub,
          signIn,
          "https://other.example",
          () => placement,
          () => {},
        );
        t.after(() => moved.close());
        for (const actor of pair) assert.ok(!moved.admit(actor, false));
        assert.deepEqual(moved.resolve({ pending }), { state: "absent" });
        assert.ok(!moved.admit("agent", true));
        const provider = enroll.list().devices.find((d) => d.role === "provider");
        assert.ok(provider);
        enroll.revoke({ id: provider.id });
        assert.deepEqual(enroll.resolve({ pending }), { state: "absent" });
        assert.ok(enroll.open({ session }).code);
      }
      for (const actor of pair) {
        assert.equal(hub.state.actor(actor).state, "closed");
        assert.ok(!enroll.admit(actor, false));
      }
      assert.ok(!enroll.admit("agent", true));
    },
  );
}

test("an expired pending pair cannot join while its timer is waiting", (t) => {
  const { enroll, expire } = fixture(t);
  const pair = enroll.claim({ role: "provider", code: enroll.invite("provider").code });
  assert.ok(pair.chatgpt && pair.executor);
  expire();
  for (const member of [pair.chatgpt, pair.executor])
    assert.ok(!enroll.admit(member.actorId, false));
});

test("one failed retirement does not skip other pending devices", (t) => {
  const { enroll, hub } = fixture(t);
  const start = () => enroll.claim({ role: "provider", code: enroll.invite("provider").code });
  const first = start(),
    next = start();
  const close = hub.state.closeActor.bind(hub.state);
  const mocked = t.mock.method(hub.state, "closeActor", (caller: string, actor: string) => {
    if (actor === first.executor?.actorId) throw new Error("simulated cleanup failure");
    close(caller, actor);
  });
  enroll.close();
  mocked.mock.restore();
  for (const actor of [first.chatgpt, next.executor, next.chatgpt]) {
    assert.ok(actor);
    assert.equal(hub.state.actor(actor.actorId).state, "closed");
  }
});

test("an unconnected provider receives no person authority and no grants", async (t) => {
  const { enroll, hub } = fixture(t);
  const { code } = enroll.invite("provider");
  const { pending, executor, chatgpt, session } = enroll.claim({ role: "provider", code });
  assert.equal(session, undefined);
  assert.ok(pending && executor && chatgpt);
  assert.equal(hub.state.bindings(executor.actorId).length, 0);
  await assert.rejects(enroll.ready({ pending }));
  await assert.rejects(enroll.ready({ pending }));
  for (const { actorId } of [executor, chatgpt])
    assert.equal(hub.state.actor(actorId).state, "closed");
});

test("the pinned coordinator proves its origin and a fresh challenge", (t) => {
  const { enroll, origin } = fixture(t);
  const { code } = enroll.invite("frontend");
  const { identity } = enroll.claim({ role: "frontend", code });
  const nonce = randomBytes(32).toString("base64url");
  const key = createPublicKey({
    key: Buffer.from(identity, "base64url"),
    format: "der",
    type: "spki",
  });
  const proof = Buffer.from(enroll.identify({ nonce }).signature, "base64url");
  const valid = (host: string, challenge: string) =>
    verify(null, Buffer.from(JSON.stringify([host, challenge])), key, proof);
  assert.ok(valid(origin, nonce));
  assert.ok(!valid("https://other.example", nonce) && !valid(origin, nonce.slice(1)));
});

test("restart closes unfinished identities and preserves completed owner access", async (t) => {
  const { enroll, hub, signIn, origin } = fixture(t);
  const owner = enroll.claim({ role: "frontend", code: enroll.invite("frontend").code });
  await enroll.ready({ pending: owner.pending });
  const pending = enroll.claim({ role: "desktop", code: enroll.invite("desktop").code });
  assert.ok(pending.chatgpt && pending.executor);
  assert.throws(() => enroll.open({ session: pending.session }));
  const restored = new Enrollment(
    hub,
    signIn,
    origin,
    () => undefined,
    () => {},
  );
  t.after(() => restored.close());
  for (const actor of [pending.chatgpt, pending.executor])
    assert.equal(hub.state.actor(actor.actorId).state, "closed");
  assert.throws(() => restored.open({ session: pending.session }));
  assert.ok(restored.open({ session: owner.session }).code);
  assert.equal(restored.list().devices.length, 1);
});

test("an invalid device file cannot close an actor", (t) => {
  const { enroll, hub, signIn, origin } = fixture(t);
  const { chatgpt } = enroll.claim({ role: "provider", code: enroll.invite("provider").code });
  assert.ok(chatgpt);
  writeFileSync(
    join(hub.state.home, "devices.json"),
    JSON.stringify([{ role: "provider", id: "bad", executor: "person", chatgpt: chatgpt.actorId }]),
  );
  assert.throws(
    () =>
      new Enrollment(
        hub,
        signIn,
        origin,
        () => undefined,
        () => {},
      ),
  );
  assert.equal(hub.state.actor(chatgpt.actorId).state, "created");
});

test("a port-zero public origin cannot authorize saved devices", async (t) => {
  const { enroll, hub, signIn, origin } = fixture(t);
  const { pending } = enroll.claim({ role: "frontend", code: enroll.invite("frontend").code });
  await enroll.ready({ pending });
  const file = join(hub.state.home, "devices.json");
  const text = readFileSync(file, "utf8");
  writeFileSync(file, text.replace(origin, `${origin}:0`));
  assert.throws(
    () =>
      new Enrollment(
        hub,
        signIn,
        origin,
        () => undefined,
        () => {},
      ),
  );
});

test("device revocation invalidates outstanding handoffs and active sessions only for that owner", async (t) => {
  const { enroll, signIn } = fixture(t);
  const pair = () => enroll.claim({ role: "frontend", code: enroll.invite("frontend").code });
  const one = pair();
  const two = pair();
  for (const { pending } of [one, two]) await enroll.ready({ pending });
  const browser = signIn.redeem(enroll.open({ session: one.session }).code);
  const spare = enroll.open({ session: one.session }).code;
  const other = signIn.redeem(enroll.open({ session: two.session }).code);
  const [first] = enroll.list().devices;
  assert.ok(first && signIn.isSession(browser));
  assert.deepEqual(Object.keys(first).sort(), ["id", "name", "role"]);
  enroll.revoke({ id: first.id });
  assert.equal(signIn.redeem(spare), undefined);
  assert.ok(!signIn.isSession(browser));
  assert.ok(signIn.isSession(other));
  assert.throws(() => enroll.open({ session: one.session }));
});
