import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { kv } from "@agentorg/interfaces";
import { describeInterface } from "@agentorg/sdk";
import { encodeFrame, FrameReader, memoryPair, parseBody, Session } from "@agentorg/wire";
import { type ChannelHandle, Hub, PERSON } from "../src/index.ts";

const marker = describeInterface(kv);

function fixture(t: test.TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "hub-admission-"));
  const hub = Hub.open(join(dir, "home"));
  const { actorId, credential } = hub.state.createActor(PERSON, { name: "Example" });
  const channels: ChannelHandle[] = [];
  t.after(async () => {
    for (const channel of channels) channel.close();
    await Promise.all(channels.map((channel) => channel.closed));
    hub.close();
    rmSync(dir, { recursive: true, force: true });
  });

  async function hello(
    name: string,
    proof: string,
    admit?: (actor: string, leased: boolean) => boolean,
    target = actorId,
  ) {
    const [local, remote] = memoryPair();
    const channel = hub.accept(remote, admit);
    channels.push(channel);
    const client = new Session(local, { client: true });
    const stream = client.open();
    const writer = stream.writable.getWriter();
    const declares = { exports: { [name]: marker } };
    // A reply body and even a transport ping can arrive before the Hub finishes hello.
    let unsubscribe!: () => void;
    const ready = new Promise<boolean>((resolve) => {
      unsubscribe = hub.onConnected((actor) => {
        if (actor === target) resolve(true);
      });
    });
    try {
      await writer.write(
        encodeFrame({ op: "hello", actorId: target, credential: proof, declares }),
      );
      await writer.close();
      const body = parseBody(await new FrameReader(stream.readable).next());
      assert.ok("error" in body || "result" in body);
      if ("error" in body) return { client, outcome: body.error.code };
      assert.ok(await Promise.race([ready, channel.closed]), "Channel closed before admission");
      return { client, outcome: "accepted" };
    } finally {
      unsubscribe();
    }
  }
  return { hub, actorId, credential, hello };
}

test("a completed permanent admission identifies one channel on one listener", async (t) => {
  const { hub, actorId, credential, hello } = fixture(t);
  const policy = () => true;
  const first = await hello("first", credential, policy);
  await first.client.ping();
  const generation = hub.admitted(actorId, policy);
  assert.ok(generation);
  assert.equal(
    hub.admitted(actorId, () => true),
    undefined,
  );
  const second = await hello("second", credential, policy);
  await second.client.ping();
  const next = hub.admitted(actorId, policy);
  assert.ok(next && next !== generation);
  const raw = await hello("raw", credential);
  await raw.client.ping();
  assert.equal(hub.admitted(actorId, policy), undefined);
});

for (const local of [false, true]) {
  test(`scoped ${local ? "local" : "enrolled"} hello requires its exact root and live child guard`, async (t) => {
    const { hub, hello } = fixture(t);
    const { state } = hub;
    const root = state.createStagedActor(PERSON, { name: "Root", initialize: false }, (fresh) => {
      state.reserveActorRoot(PERSON, fresh.actorId);
    });
    const child = state.createChildActor(PERSON, root.actorId, { name: "Child" });
    const join = (who: typeof root, admit?: () => boolean) =>
      hello("slot", who.credential, admit, who.actorId);
    const policy = local ? undefined : () => true;
    assert.equal((await join(root)).outcome, "forbidden");
    const end = local ? hub.allowLocalFamily(root.actorId) : undefined;
    const parent = await join(root, policy);
    assert.equal(parent.outcome, "accepted");
    await parent.client.ping();
    assert.equal((await join(root, policy)).outcome, "forbidden");
    assert.equal((await join(child, policy)).outcome, "forbidden");
    let authorized = false;
    const release = hub.guardChildren(root.actorId, (id) => authorized && id === child.actorId);
    assert.equal((await join(child, policy)).outcome, "forbidden");
    authorized = true;
    assert.equal((await join(child, () => true)).outcome, "forbidden");
    if (!local) assert.equal((await join(child)).outcome, "forbidden");
    assert.equal((await join(child, policy)).outcome, "accepted");
    release();
    end?.();
    assert.equal((await join(root)).outcome, "forbidden");
  });
}

test("a child loses dispatch when the exact caller is no longer authorized after input validation", async (t) => {
  const { hub, actorId, credential, hello } = fixture(t);
  const { state } = hub;
  const root = state.createStagedActor(PERSON, { name: "Root", initialize: false }, (fresh) => {
    state.reserveActorRoot(PERSON, fresh.actorId);
  });
  const child = state.createChildActor(PERSON, root.actorId, { name: "Child" });
  const policy = () => true;
  const parent = await hello("slot", root.credential, policy, root.actorId);
  await parent.client.ping();
  const seen: string[] = [];
  hub.guardChildren(root.actorId, (id, caller, slot) => {
    if (id !== child.actorId) return false;
    if (!caller) return true;
    if (caller !== actorId || slot !== "files") return false;
    seen.push(slot);
    return seen.length === 1;
  });
  const provider = await hello("store", child.credential, policy, child.actorId);
  await provider.client.ping();
  state.expose(PERSON, { provider: child.actorId, export: "store", to: actorId, as: "files" });
  const consumer = await hello("client", credential);
  const stream = consumer.client.open();
  const writer = stream.writable.getWriter();
  await writer.write(encodeFrame({ op: "call", slot: "files", method: "get" }));
  await writer.write(encodeFrame({ input: { key: "example" } }));
  await writer.close();
  const body = parseBody(await new FrameReader(stream.readable).next());
  assert.ok("error" in body && body.error.name === "NotConnected");
  assert.deepEqual(seen, ["files", "files"]);
});

for (const leased of [false, true]) {
  const kind = leased ? "leased" : "permanent";
  test(`denied ${kind} hello preserves the unfiltered channel and exports`, async (t) => {
    const { hub, actorId, credential, hello } = fixture(t);
    const proof = leased ? hub.lease(actorId) : credential;
    const active = await hello("original", proof);
    assert.equal(active.outcome, "accepted");
    const seen: boolean[] = [];
    const denied = await hello("replacement", proof, (actor, lease) => {
      if (actor === actorId) seen.push(lease);
      return false;
    });
    assert.equal(denied.outcome, "forbidden");
    assert.deepEqual(seen, [leased]);
    assert.ok(hub.state.declaration(actorId, "export", "original"));
    assert.equal(hub.state.declaration(actorId, "export", "replacement"), undefined);
    await active.client.ping();
  });

  test(`a ${kind} admission is rechecked before declarations commit`, async (t) => {
    const { hub, actorId, credential, hello } = fixture(t);
    const proof = leased ? hub.lease(actorId) : credential;
    const seen: boolean[] = [];
    const denied = await hello("pending", proof, (_, lease) => seen.push(lease) === 1);
    assert.equal(denied.outcome, "forbidden");
    assert.deepEqual(seen, [leased, leased]);
    assert.equal(hub.connected(actorId), false);
    assert.equal(hub.state.declaration(actorId, "export", "pending"), undefined);
    const allowed = await hello("ready", proof, (id, lease) => id === actorId && lease === leased);
    assert.equal(allowed.outcome, "accepted");
    assert.ok(hub.state.declaration(actorId, "export", "ready"));
  });
}

test("only an authenticated channel reaches admission and a thrown check denies it", async (t) => {
  const { hub, actorId, credential, hello } = fixture(t);
  const previous = hub.lease(actorId);
  const current = hub.lease(actorId);
  let calls = 0;
  const check = () => {
    calls++;
    throw new Error("Admission unavailable");
  };
  for (const proof of [credential, previous]) {
    assert.equal((await hello("pending", proof, check)).outcome, "forbidden");
  }
  assert.equal(calls, 0);
  assert.equal((await hello("pending", current, check)).outcome, "forbidden");
  assert.equal(calls, 1);
  assert.equal(hub.connected(actorId), false);
  assert.equal(hub.state.declaration(actorId, "export", "pending"), undefined);
});

test("revoking a lease during the final admission check fails closed", async (t) => {
  const { hub, actorId, hello } = fixture(t);
  let calls = 0;
  const denied = await hello("pending", hub.lease(actorId), () => {
    if (++calls === 2) hub.revoke(actorId);
    return true;
  });
  assert.equal(denied.outcome, "forbidden");
  assert.equal(hub.connected(actorId), false);
  assert.equal(hub.state.declaration(actorId, "export", "pending"), undefined);
});
