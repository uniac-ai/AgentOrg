import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { Hub } from "@agentorg/hub";
import { hubActors, llmSession, PERSON, providerLogin } from "@agentorg/interfaces";
import { describeInterface } from "@agentorg/sdk";
import { Devices, token } from "../src/devices.js";
import { type Computer, Enrollment } from "../src/enrollment.js";
import { SignIn } from "../src/signin.js";

const origin = "https://coordinator.example";

function fixture(t: test.TestContext) {
  const home = mkdtempSync(join(tmpdir(), "desktop-pair-"));
  const hub = Hub.open(home);
  const { state } = hub;
  const records = join(home, "devices.json");
  const instances: Enrollment[] = [];
  const registered = new Set<string>();
  const channels = new Map<string, object>();
  const actors = describeInterface(hubActors);
  const manager = state.createActor(PERSON, { name: "Management" }).actorId;
  state.declareExternal(manager, { slots: {}, exports: { computerActors: actors } });
  const policy: Computer = {
    prepare(root) {
      assert.equal(state.actorRoot(root), root);
      assert.deepEqual(state.bindings(root), []);
    },
    register(root) {
      assert.ok(channels.has(root));
      if (!state.binding(root, "actors"))
        state.bind(PERSON, {
          consumer: root,
          slot: "actors",
          provider: manager,
          export: "computerActors",
        });
      registered.add(root);
    },
    ready: (root) => registered.has(root),
  };
  let now = 0;
  const losses = new Set<(id: string) => void>();
  t.mock.method(hub, "onDisconnected", (lost: (id: string) => void) => {
    losses.add(lost);
    return () => losses.delete(lost);
  });
  t.mock.method(hub, "connected", (id: string) => !state.actorRoot(id) || channels.has(id));
  t.mock.method(hub, "admitted", (root: string) => channels.get(root));
  function connect(root: string) {
    state.declareExternal(root, { slots: { actors }, exports: {} });
    channels.set(root, {});
  }
  function disconnect(root: string) {
    channels.delete(root);
    registered.delete(root);
    for (const lost of losses) lost(root);
  }
  function open(at = origin, allowed = true) {
    const enroll = new Enrollment(
      hub,
      new SignIn(),
      at,
      () => ({
        current: () => true,
        assigned: () => false,
        leaseExecutor: () => undefined,
        ready: async () => true,
        register: async () => {},
      }),
      () => {},
      () => now,
      () => (allowed ? policy : undefined),
    );
    instances.push(enroll);
    return enroll;
  }
  const enroll = open();
  function claim(name?: string) {
    const { executor, chatgpt, computer, pending, session } = enroll.claim({
      role: "desktop",
      computer: true,
      code: enroll.invite("desktop-computer").code,
      name,
    });
    assert.ok(executor && chatgpt && computer && session);
    const model = describeInterface(llmSession);
    state.declareExternal(chatgpt.actorId, {
      slots: {},
      exports: { session: model, plan: describeInterface(providerLogin) },
    });
    state.declareExternal(executor.actorId, { slots: { model }, exports: {} });
    const challenge = () => {
      const nonce = token();
      enroll.identify({ actorId: computer.actorId, nonce });
      return { ...computer, nonce };
    };
    return {
      root: computer.actorId,
      executor: executor.actorId,
      plan: chatgpt.actorId,
      pending,
      session,
      challenge,
    };
  }
  t.after(() => {
    for (const instance of instances) instance.close();
    hub.close();
    rmSync(home, { recursive: true, force: true });
  });
  return {
    enroll,
    open,
    claim,
    state,
    connect,
    disconnect,
    manager,
    policy,
    registered,
    records,
    expire: () => (now += 120_001),
  };
}

test("a Mac reserves the shortest unused owner prefix across active and staged names", (t) => {
  const { records } = fixture(t);
  const devices = new Devices(dirname(records), origin);
  const id = "7b42a1bc-1234-4abc-9146-abcdef123456";
  assert.equal(devices.macName(id), "Mac · 7B42A1");
  devices.add([
    {
      role: "owner",
      id: "12345678-1234-4abc-9146-abcdef123456",
      origin,
      name: "Mac · 7B42A1",
      hash: token(),
    },
  ]);
  assert.equal(devices.macName(id), "Mac · 7B42A1B");
  devices.stage({
    role: "pending",
    id: "23456789-1234-4abc-9146-abcdef123456",
    name: "Mac · 7B42A1B",
    executor: "act_1234567890abcdef",
    chatgpt: "act_2234567890abcdef",
    origin,
  });
  assert.equal(devices.list().length, 1);
  assert.equal(devices.macName(id), "Mac · 7B42A1BC");
});

test("a paired Mac keeps one label through reversed activation and provider loss", async (t) => {
  const { enroll, claim, open, state, connect, registered } = fixture(t);
  const first = claim();
  const second = claim();
  assert.throws(() => enroll.open({ session: first.session, embedded: true }));
  for (const { pending } of [second, first]) await enroll.ready({ pending });
  assert.equal(registered.size, 0);
  const labels = new Set<string>();
  for (const { session, executor, root } of [first, second]) {
    const { label } = enroll.open({ session, embedded: true });
    assert.ok(label);
    const rows = enroll.list().devices.filter((row) => row.name === label);
    assert.deepEqual(rows.map((row) => row.role).sort(), ["computer", "owner", "provider"]);
    const owner = rows.find((row) => row.role === "owner");
    assert.ok(owner);
    assert.match(label, /^Mac · [0-9A-F]{6,32}$/);
    assert.ok(`Mac · ${owner.id.replaceAll("-", "").toUpperCase()}`.startsWith(label));
    assert.equal(state.actor(executor).name, label);
    assert.equal(state.actor(root).name, label);
    assert.deepEqual(Object.keys(enroll.open({ session })), ["code"]);
    labels.add(label);
  }
  assert.equal(labels.size, 2);
  for (const mac of [second, first]) {
    connect(mac.root);
    enroll.activate(mac.challenge());
    assert.equal(state.actor(mac.root).name, state.actor(mac.executor).name);
  }
  const label = state.actor(first.executor).name;
  const device = enroll.list().devices.find((row) => row.name === label && row.role === "provider");
  assert.ok(device);
  enroll.revoke({ id: device.id });
  const restored = open();
  assert.equal(restored.open({ session: first.session, embedded: true }).label, label);
  assert.throws(() => restored.open({ session: token(), embedded: true }));
});

test("old desktops, explicit lookalikes and standalone providers keep their names", async (t) => {
  const { claim, enroll, state, open } = fixture(t);
  const legacy = claim("Executor");
  const named = claim("Mac · 7B42A1");
  for (const { pending } of [legacy, named]) await enroll.ready({ pending });
  const restored = open();
  for (const mac of [legacy, named]) {
    const name = mac === legacy ? "Executor" : "Mac · 7B42A1";
    assert.equal(state.actor(mac.executor).name, name);
    assert.equal(state.actor(mac.root).name, name);
    assert.deepEqual(Object.keys(restored.open({ session: mac.session, embedded: true })), [
      "code",
    ]);
  }
  for (const role of ["desktop", "provider"] as const) {
    const reply = restored.claim({ role, code: restored.invite(role).code });
    assert.ok(reply.executor);
    assert.equal(state.actor(reply.executor.actorId).name, "Executor");
  }
  const plain = restored.claim({
    role: "desktop",
    code: restored.invite("desktop").code,
    computer: true,
  });
  assert.ok(plain.executor && !plain.computer);
  assert.match(state.actor(plain.executor.actorId).name, /^Mac · [0-9A-F]{6,32}$/);
});

test("desktop capability alone never upgrades a plain invitation", (t) => {
  const { enroll, open, registered } = fixture(t);
  const disabled = open(origin, false);
  assert.deepEqual(disabled.list(), { devices: [] });
  assert.throws(() => disabled.invite("desktop-computer"));
  assert.equal(enroll.list().computer, true);
  for (const capability of [{}, { computer: true }]) {
    const prior = enroll.claim({
      role: "desktop",
      code: enroll.invite("desktop").code,
      ...capability,
    });
    assert.ok(prior.executor && prior.chatgpt && prior.session);
    assert.ok(!prior.computer);
  }
  const code = enroll.invite("desktop-computer").code;
  assert.throws(() => enroll.claim({ role: "desktop", code }));
  assert.throws(() =>
    enroll.claim({ role: "provider", code: enroll.invite("provider").code, computer: true }),
  );
  assert.equal(registered.size, 0);
});

test("only a committed dormant root can activate once on its exact enrolled channel", async (t) => {
  const { enroll, claim, open, state, connect, disconnect, manager, registered, expire } =
    fixture(t);
  const { root, pending, challenge } = claim();
  assert.ok(!enroll.admit(root, false));
  assert.throws(challenge);
  await enroll.ready({ pending });
  assert.equal(registered.size, 0);
  assert.ok(enroll.admit(root, false) && !enroll.admit(root, true));
  assert.throws(challenge);
  const other = open("https://different.example");
  assert.ok(!other.admit(root, false));
  connect(root);
  const delayed = challenge();
  disconnect(root);
  connect(root);
  assert.throws(() => enroll.activate(delayed));
  const expired = challenge();
  expire();
  assert.throws(() => enroll.activate(expired));
  const input = challenge();
  assert.throws(() => other.activate(input));
  assert.throws(() => enroll.activate({ ...input, credential: token() }));
  assert.throws(() => enroll.activate({ ...input, nonce: token() }));
  assert.throws(() => enroll.activate({ ...input, code: token() }));
  const child = () => state.createChildActor(PERSON, root, { name: "Child" }).actorId;
  const stale = child();
  assert.ok(!enroll.admit(stale, false));
  assert.deepEqual(enroll.activate(input), { manager });
  assert.equal(state.actor(stale).state, "closed");
  assert.throws(() => enroll.activate(input));
  assert.throws(challenge);
  const live = child();
  assert.ok(enroll.admit(live, false));
  assert.ok(!enroll.admit(live, true) && !other.admit(live, false));
  disconnect(root);
  assert.equal(state.actor(live).state, "closed");
  connect(root);
  assert.ok(!enroll.admit(live, false));
  assert.throws(() => enroll.activate(input));
  assert.deepEqual(enroll.activate(challenge()), { manager });
  assert.equal(state.actor(live).state, "closed");
});

test("a failed attempt cannot retry in place or disturb a separately admitted Mac", async (t) => {
  const { enroll, claim, connect, disconnect, policy, state } = fixture(t);
  const first = claim();
  await enroll.ready({ pending: first.pending });
  connect(first.root);
  enroll.activate(first.challenge());
  const child = state.createChildActor(PERSON, first.root, { name: "Child" }).actorId;
  const second = claim();
  await enroll.ready({ pending: second.pending });
  connect(second.root);
  const input = second.challenge();
  const fault = t.mock.method(policy, "register", () => {
    throw new Error("refused");
  });
  assert.throws(() => enroll.activate(input));
  fault.mock.restore();
  assert.throws(second.challenge);
  assert.throws(() => enroll.activate(input));
  disconnect(second.root);
  assert.ok(enroll.admit(child, false));
  assert.ok(enroll.open({ session: second.session }).code);
});

test("a lost chat completion remains recoverable after independent computer revocation", async (t) => {
  const { enroll, claim, open, state } = fixture(t);
  const { root, executor, pending, session } = claim();
  await enroll.ready({ pending });
  const restored = open();
  const device = restored.list().devices.find((row) => row.role === "computer");
  assert.ok(device);
  const fault = t.mock.method(Devices.prototype, "remove", () => {
    throw new Error("ledger write failed");
  });
  assert.throws(() => restored.revoke({ id: device.id }), /ledger write failed/);
  fault.mock.restore();
  assert.equal(restored.resolve({ pending }).state, "active");
  assert.equal(state.actor(root).state, "closed");
  restored.revoke({ id: device.id });
  const recovery = open();
  assert.equal(recovery.resolve({ pending }).state, "active");
  await assert.rejects(recovery.ready({ pending }));
  assert.ok(!recovery.admit(root, false));
  assert.ok(recovery.admit(executor, false));
  assert.ok(recovery.open({ session }).code);
  assert.ok(!recovery.list().devices.some((row) => row.role === "computer"));
});

test("failure committing the pair rolls it back without retiring an earlier one", async (t) => {
  const { enroll, claim, state } = fixture(t);
  const prior = claim();
  await enroll.ready({ pending: prior.pending });
  const current = claim();
  const fault = t.mock.method(Devices.prototype, "add", () => {
    throw new Error("activation failed");
  });
  await assert.rejects(enroll.ready({ pending: current.pending }));
  fault.mock.restore();
  for (const id of [current.root, current.executor, current.plan])
    assert.equal(state.actor(id).state, "closed");
  assert.throws(() => enroll.open({ session: current.session }));
  assert.ok(enroll.admit(prior.root, false));
  assert.ok(enroll.open({ session: prior.session }).code);
});

test("restart verifies the complete staged actor set before retiring any member", (t) => {
  const { claim, state, records, open, expire, enroll } = fixture(t);
  const { root, executor, plan } = claim();
  expire();
  assert.ok(!enroll.admit(root, false));
  const saved = readFileSync(records, "utf8");
  const other = state.createActor(PERSON, { name: "Unrelated" }).actorId;
  for (const id of [root, executor, plan]) {
    writeFileSync(records, saved.replace(id, other));
    assert.throws(() => open());
    for (const member of [root, executor, plan, other])
      assert.equal(state.actor(member).state, "created");
  }
  writeFileSync(records, saved);
  open();
  for (const id of [root, executor, plan]) assert.equal(state.actor(id).state, "closed");
  assert.equal(state.actor(other).state, "created");
});
