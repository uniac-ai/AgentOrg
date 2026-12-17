// Only streams and an inert host. No browser, platform signal or program startup.
import assert from "node:assert/strict";
import { EventEmitter, once } from "node:events";
import { PassThrough } from "node:stream";
import test from "node:test";
import { launch } from "./launch.mjs";

const ticket = "x".repeat(43);
const local = { mode: "local", home: "/fixture" };
const connect = { mode: "connect", home: "/fixture", coordinator: "https://fixture.invalid" };

function host(
  issue,
  starting = async () => {},
  request = local,
  url = "http://127.0.0.1:41500",
  folders,
) {
  const input = new PassThrough();
  const signals = new EventEmitter();
  const closed = Promise.withResolvers();
  const messages = [];
  const send = (value) => input.write(`${JSON.stringify(value)}\n`);
  let cleanups = 0;
  let opens = 0;
  const start = async (config, { shutdown }) => {
    assert.deepEqual(config, request);
    await starting(shutdown.signal);
    return {
      url,
      folders,
      embeddedTicket: () => issue(shutdown.signal),
      open: async () => {
        opens++;
        return true;
      },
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
      if (msg.event !== "error") signals.emit(msg.event, msg);
    },
    signals,
  );
  send(request);
  return {
    input,
    signals,
    messages,
    done,
    send,
    lose: () => closed.resolve({ lost: true }),
    cleanups: () => cleanups,
    opens: () => opens,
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
  test(`${close} cancels a pending dashboard handoff`, { timeout: 3000 }, async () => {
    const entered = Promise.withResolvers();
    const finish = Promise.withResolvers();
    const h = host(async (signal) => {
      entered.resolve(signal);
      return finish.promise;
    });
    const signal = await entered.promise;
    const aborted = once(signal, "abort");
    if (close === "EOF") h.input.end();
    else if (close === "quit") h.send({ action: "quit" });
    else if (close === "loss") h.lose();
    else h.signals.emit(close);
    await aborted;
    finish.resolve({ ticket });
    await h.done;
    assert.equal(h.cleanups(), 1);
    assert.equal(h.opens(), 0);
    assert.deepEqual(h.messages, close === "loss" ? [{ event: "error", reason: "startup" }] : []);
  });
}

test("after startup an exception opening the first dashboard is an open error", async () => {
  const h = host(async () => {
    throw new Error();
  });
  await h.done;
  assert.deepEqual(h.messages, [{ event: "error", reason: "open" }]);
  assert.equal(h.cleanups(), 1);
});

for (const request of [local, connect]) {
  test(`embedded ${request.mode} sends one bounded handoff without a browser`, async () => {
    const h = host(async () => ({ ticket }), undefined, request);
    await once(h.signals, "ready");
    h.send({ action: "quit" });
    await h.done;
    assert.equal(h.opens(), 0);
    assert.deepEqual(h.messages, [{ event: "ready", port: "41500", ticket }]);
    assert(Buffer.byteLength(JSON.stringify(h.messages[0])) + 1 <= 256);
    assert.equal(h.cleanups(), 1);
  });
}

test("only Connect may include the paired Mac name in the private ready frame", async () => {
  for (const label of ["Mac · 7B42A1", `Mac · ${"A".repeat(32)}`]) {
    const issue = async () => ({ ticket, label });
    const h = host(issue, undefined, connect);
    await Promise.race([once(h.signals, "ready"), h.done]);
    assert.equal(h.messages[0]?.event, "ready");
    h.send({ action: "quit" });
    await h.done;
    assert.deepEqual(h.messages, [{ event: "ready", port: "41500", ticket, label }]);
    assert(Buffer.byteLength(JSON.stringify(h.messages[0])) + 1 <= 256);
    const rejected = host(issue);
    await rejected.done;
    assert.deepEqual(rejected.messages, [{ event: "error", reason: "open" }]);
  }
  const invalid = [ticket, { ticket, label: 1 }, { ticket, label: "https://fixture.invalid" }];
  for (const value of invalid) {
    const h = host(async () => value, undefined, connect);
    await h.done;
    assert.deepEqual(h.messages, [{ event: "error", reason: "open" }]);
  }
});

test("a second start or open cannot replace the running desktop session", async () => {
  for (const command of [local, { action: "open" }]) {
    const h = host(async () => ({ ticket }));
    await once(h.signals, "ready");
    h.send(command);
    await assert.rejects(h.done);
    assert.equal(h.messages.length, 1);
    assert.equal(h.cleanups(), 1);
  }
});

test("invalid dashboard destinations and ticket formats fail without exposing their values", async () => {
  for (const url of [
    "http://localhost:41500",
    "http://127.1:41500",
    "http://127.0.0.1:07731",
    "http://127.0.0.1:7731",
    "http://127.0.0.1:80",
    "http://127.0.0.1:65536",
    "http://127.0.0.1:41500/",
    "https://other.invalid",
  ]) {
    let issued = false;
    const h = host(
      async () => {
        issued = true;
        return { ticket };
      },
      undefined,
      local,
      url,
    );
    await h.done;
    assert(!issued);
    assert.deepEqual(h.messages, [{ event: "error", reason: "open" }]);
  }
  for (const invalid of [
    null,
    [ticket],
    "",
    ticket.slice(1),
    `${ticket}x`,
    `${ticket.slice(1)}#`,
  ]) {
    const h = host(async () => ({ ticket: invalid }));
    await h.done;
    assert.deepEqual(h.messages, [{ event: "error", reason: "open" }]);
    assert.equal(h.opens(), 0);
    assert.equal(h.cleanups(), 1);
  }
});

async function mounted(change) {
  const lost = Promise.withResolvers();
  const calls = [];
  const h = host(async () => ({ ticket }), undefined, local, undefined, {
    lost: lost.promise,
    async request(value) {
      calls.push(value);
      return change(value);
    },
  });
  await once(h.signals, "ready");
  const request = (number, value) => {
    const response = once(h.signals, "folders");
    h.send({ action: "folders", request: String(number), value });
    return Promise.race([response.then(([reply]) => reply), h.done]);
  };
  return { ...h, request, calls, unavailable: lost.resolve };
}

test("a desktop without folder support still reports status and keeps chat running", async () => {
  const h = host(async () => ({ ticket }));
  await once(h.signals, "ready");
  const reply = once(h.signals, "folders");
  h.send({ action: "folders", request: "1", value: "status" });
  assert.deepEqual(await Promise.race([reply, h.done]), [
    { event: "folders", request: "1", state: "unavailable" },
  ]);
  assert.equal(h.cleanups(), 0);
  h.input.end();
  await h.done;
});

test("only a mounted session can explicitly enable, stop and re-enable folders", async () => {
  const h = await mounted((value) => (value === "on" ? "on" : "off"));
  assert.deepEqual(h.calls, []);
  const actions = ["status", "on", "off", "on"];
  for (const [i, value] of actions.entries())
    assert.deepEqual(await h.request(i + 1, value), {
      event: "folders",
      request: String(i + 1),
      state: value === "on" ? "on" : "off",
    });
  h.input.end();
  await h.done;
  assert.deepEqual(h.calls, actions);
});

for (const reason of ["document replacement", "loss"]) {
  test(`${reason} invalidates a late folder activation without closing chat`, async () => {
    const pending = Promise.withResolvers();
    const entered = Promise.withResolvers();
    const h = await mounted((value) => {
      if (value !== "on") return "off";
      entered.resolve();
      return pending.promise;
    });
    await h.request(1, "status");
    const response = h.request(2, "on");
    await entered.promise;
    if (reason === "loss") h.unavailable();
    else h.send({ action: "folders", request: "3", value: "off" });
    assert.deepEqual(await response, {
      event: "folders",
      request: reason === "loss" ? "0" : "3",
      state: reason === "loss" ? "unavailable" : "off",
    });
    pending.resolve("on");
    await new Promise((done) => setImmediate(done));
    assert.equal(h.messages.length, 3);
    assert.equal(h.cleanups(), 0);
    if (reason === "loss") {
      assert.equal((await h.request(3, "on")).state, "unavailable");
      assert.deepEqual(h.calls, ["status", "on"]);
    } else {
      assert.equal((await h.request(4, "status")).state, "off");
      assert.deepEqual(h.calls, ["status", "on", "off", "status"]);
    }
    h.input.end();
    await h.done;
  });
}

test("unmounted, malformed and repeated native controls cannot authorize access", async () => {
  for (const request of ["0", "1", "02", 2, "1000000000", "3"]) {
    const h = await mounted(() => "off");
    await h.request(1, "status");
    h.send({ action: "folders", request, value: "on" });
    await assert.rejects(h.done);
    assert.deepEqual(h.calls, ["status"]);
  }
  const h = await mounted(() => "off");
  h.send({ action: "folders", request: "1", value: "on" });
  await assert.rejects(h.done);
  assert.deepEqual(h.calls, []);
  const duplicate = await mounted(() => "off");
  await duplicate.request(1, "status");
  duplicate.input.write('{"action":"folders","request":"2","value":"off","value":"on"}\n');
  await assert.rejects(duplicate.done);
  assert.deepEqual(duplicate.calls, ["status"]);
});
