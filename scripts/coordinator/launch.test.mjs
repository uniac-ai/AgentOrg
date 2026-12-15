// Only streams and an inert host. No browser, platform signal or program startup.
import assert from "node:assert/strict";
import { EventEmitter, once } from "node:events";
import { PassThrough } from "node:stream";
import test from "node:test";
import { launch } from "./launch.mjs";

function host(open, starting = async () => {}) {
  const input = new PassThrough();
  const signals = new EventEmitter();
  const closed = Promise.withResolvers();
  const messages = [];
  const send = (value) => input.write(`${JSON.stringify(value)}\n`);
  let cleanups = 0;
  const start = async (_, { shutdown }) => {
    await starting(shutdown.signal);
    return {
      open: () => open(shutdown.signal),
      closed: closed.promise,
      close: async () => {
        cleanups++;
      },
    };
  };
  const done = launch(
    input,
    start,
    (msg) => {
      messages.push(msg);
      if (msg.event === "ready") signals.emit("ready");
    },
    signals,
  );
  send({ mode: "local", home: "/fixture" });
  return {
    input,
    signals,
    messages,
    done,
    send,
    lose: () => closed.resolve({ lost: true }),
    cleanups: () => cleanups,
  };
}

for (const action of ["EOF", "quit"]) {
  test(`${action} cancels pending startup before opening or announcing readiness`, {
    timeout: 3000,
  }, async () => {
    const entered = Promise.withResolvers();
    const resume = Promise.withResolvers();
    let opens = 0;
    const h = host(
      async () => ++opens,
      async (signal) => {
        entered.resolve(signal);
        await resume.promise;
      },
    );
    const signal = await entered.promise;
    const aborted = once(signal, "abort");
    if (action === "EOF") h.input.end();
    else h.send({ action: "quit" });
    await aborted;
    resume.resolve();
    await h.done;
    assert.equal(opens, 0);
    assert.deepEqual(h.messages, []);
    assert.equal(h.cleanups(), 1);
  });
}

for (const close of ["EOF", "quit", "loss", "SIGTERM"]) {
  for (const reopen of [false, true]) {
    test(`${close} cancels a pending ${reopen ? "reopen" : "initial open"}`, {
      timeout: 3000,
    }, async () => {
      const entered = Promise.withResolvers();
      const finish = Promise.withResolvers();
      let count = 0;
      const h = host(async (signal) => {
        if (reopen && count++ === 0) return true;
        entered.resolve(signal);
        return finish.promise;
      });
      if (reopen) {
        await once(h.signals, "ready");
        h.send({ action: "open" });
      }
      const signal = await entered.promise;
      const aborted = once(signal, "abort");
      if (close === "EOF") h.input.end();
      else if (close === "quit") h.send({ action: "quit" });
      else if (close === "loss") h.lose();
      else h.signals.emit(close);
      await aborted;
      finish.resolve(true);
      await h.done;
      assert.equal(h.cleanups(), 1);
      assert.deepEqual(h.messages, [
        ...(reopen ? [{ event: "ready" }] : []),
        ...(close === "loss" ? [{ event: "error", reason: "startup" }] : []),
      ]);
    });
  }
}

test("after startup an exception opening the first dashboard is an open error", async () => {
  const h = host(async () => {
    throw new Error();
  });
  await h.done;
  assert.deepEqual(h.messages, [{ event: "error", reason: "open" }]);
  assert.equal(h.cleanups(), 1);
});

test("a normal reopen reaches ready twice and cleans up once", async () => {
  const h = host(async () => true);
  await once(h.signals, "ready");
  h.send({ action: "open" });
  await once(h.signals, "ready");
  h.send({ action: "quit" });
  await h.done;
  assert.deepEqual(h.messages, [{ event: "ready" }, { event: "ready" }]);
  assert.equal(h.cleanups(), 1);
});
