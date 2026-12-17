import assert from "node:assert/strict";
import test from "node:test";
import { folderControl, type Service } from "../src/folder-control.ts";

function event() {
  let fire!: () => void;
  const promise = new Promise<void>((done) => {
    fire = done;
  });
  return { fire, promise };
}

function fixture() {
  const granted = event();
  const hello = event();
  const closed = event();
  const disconnected = event();
  const quit = new AbortController();
  const replies: string[] = [];
  const log: string[] = [];
  let settings: Parameters<Service["attach"]>[0] | undefined;
  let retire = async () => {};
  let refused = false;
  const service: Service = {
    closed: closed.promise,
    async attach(input) {
      settings = input;
      assert(!input.ready());
      assert.equal(input.actorId, "fixture");
      log.push("hello");
      hello.fire();
      return {
        closed: disconnected.promise,
        async close() {
          log.push("close");
          await retire();
        },
      };
    },
  };
  const remote = async (signal: AbortSignal) => {
    signal.throwIfAborted();
    log.push("check");
    return {
      hubUrl: "inert",
      actorId: "fixture",
      credential: "fixture",
      async register() {
        log.push("register");
        await granted.promise;
        if (refused) throw new Error("inert lost reply");
        return "manager";
      },
    };
  };
  const connect = () =>
    folderControl(service, { remote }, quit.signal, () => replies.push("fatal"));
  return {
    service,
    quit,
    connect,
    granted,
    hello,
    log,
    replies,
    closed,
    disconnected,
    ready: (caller?: string) => settings?.ready(caller),
    refuse() {
      refused = true;
    },
    hold: (release: () => Promise<void>) => {
      retire = release;
    },
  };
}

test("no earlier pairing can acquire a computer during startup or an activation attempt", async () => {
  const f = fixture();
  const control = folderControl(f.service, {}, f.quit.signal, () => assert.fail());
  assert.equal(await control.request("status"), "unpaired");
  assert.equal(await control.request("on"), "unpaired");
  assert.deepEqual(f.log, []);
  await control.close();
});

test("each explicit On needs its own hello, current manager and connection", async () => {
  const f = fixture();
  const control = f.connect();
  assert.equal(await control.request("status"), "off");
  assert.deepEqual(f.log, []);
  const on = control.request("on");
  await f.hello.promise;
  assert.equal(f.ready(), false);
  f.granted.fire();
  assert.equal(await on, "on");
  assert(f.ready("manager"));
  assert.equal(f.ready("other"), false);
  const off = control.request("off");
  assert.equal(f.ready(), false);
  assert.equal(await off, "off");
  assert.equal(await control.request("on"), "on");
  f.quit.abort();
  assert.equal(f.ready(), false);
  await control.close();
  assert.deepEqual(f.log, [
    "check",
    "hello",
    "register",
    "close",
    "check",
    "hello",
    "register",
    "close",
  ]);
});

test("document replacement fences a delayed reply and waits for verified shutdown", async () => {
  const f = fixture();
  const control = f.connect();
  const drain = event();
  f.hold(() => drain.promise);
  const on = control.request("on");
  await f.hello.promise;
  const off = control.request("off");
  f.granted.fire();
  let stopped = false;
  void off.then(() => {
    stopped = true;
  });
  await new Promise((done) => setImmediate(done));
  assert(!stopped && !f.ready());
  drain.fire();
  assert.equal(await off, "off");
  assert.notEqual(await on, "on");
  await control.close();
  assert.equal(f.log.filter((name) => name === "close").length, 1);
});

test("lost registration closes that channel and never retries or authorizes the manager", async () => {
  const f = fixture();
  const control = f.connect();
  f.refuse();
  f.granted.fire();
  assert.equal(await control.request("on"), "unavailable");
  assert.equal(f.ready("manager"), false);
  assert.equal(await control.request("on"), "unavailable");
  assert.deepEqual(f.log, ["check", "hello", "register", "close"]);
  assert.deepEqual(f.replies, []);
});

test("a delayed loss from the previous connector cannot retire a new activation", async () => {
  const f = fixture();
  const old = event();
  let count = 0;
  const attach = f.service.attach;
  f.service.attach = async (input) => {
    const link = await attach(input);
    return ++count === 1 ? { ...link, closed: old.promise } : link;
  };
  const control = f.connect();
  f.granted.fire();
  assert.equal(await control.request("on"), "on");
  assert.equal(await control.request("off"), "off");
  assert.equal(await control.request("on"), "on");
  old.fire();
  await Promise.resolve();
  assert(f.ready("manager"));
  assert.equal(await control.request("off"), "off");
  assert.equal(count, 2);
});

for (const kind of ["disconnected", "closed"] as const) {
  test(`unexpected ${kind} preserves chat only after verified withdrawal`, async () => {
    const f = fixture();
    const control = f.connect();
    f.granted.fire();
    assert.equal(await control.request("on"), "on");
    f[kind].fire();
    await control.lost;
    assert.equal(f.ready(), false);
    assert.equal(await control.request("on"), "unavailable");
    assert.deepEqual(f.replies, []);
    assert.deepEqual(f.log, ["check", "hello", "register", "close"]);
    await control.close();
  });
}

test("an uncertain teardown requires host shutdown", async () => {
  const f = fixture();
  const control = f.connect();
  f.granted.fire();
  assert.equal(await control.request("on"), "on");
  f.hold(async () => {
    throw new Error("inert failure");
  });
  f.disconnected.fire();
  await new Promise((done) => setImmediate(done));
  assert.deepEqual(f.replies, ["fatal"]);
  assert.equal(f.ready(), false);
  await assert.rejects(control.close());
});
