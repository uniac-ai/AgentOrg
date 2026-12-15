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
  ) {
    const [local, remote] = memoryPair();
    channels.push(hub.accept(remote, admit));
    const client = new Session(local, { client: true });
    const stream = client.open();
    const writer = stream.writable.getWriter();
    const declares = { exports: { [name]: marker } };
    await writer.write(encodeFrame({ op: "hello", actorId, credential: proof, declares }));
    await writer.close();
    const body = parseBody(await new FrameReader(stream.readable).next());
    assert.ok("error" in body || "result" in body);
    return { client, outcome: "error" in body ? body.error.code : "accepted" };
  }
  return { hub, actorId, credential, hello };
}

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
