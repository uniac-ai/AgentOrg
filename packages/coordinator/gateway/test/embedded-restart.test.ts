import assert from "node:assert/strict";
import { once } from "node:events";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Hub, listen } from "@agentorg/hub";
import WebSocket from "ws";
import { hash, token } from "../src/devices.js";
import { startGateway } from "../src/gateway.js";

async function start(home: string, port?: number, enrollment = false) {
  const hub = Hub.open(home);
  const listener = await listen(hub);
  return startGateway({
    home,
    hub,
    frontend: home,
    version: "test",
    port,
    embeddedOnly: true,
    enrollment,
    hubUrl: listener.url,
    closeListener: listener.close,
    startPrograms: async () => ({ close: async () => {} }),
  });
}

async function signIn(origin: string, code: string) {
  const response = await fetch(`${origin}/api/session`, {
    method: "POST",
    headers: { Origin: origin, "Content-Type": "application/json" },
    body: JSON.stringify({ code }),
  });
  assert.equal(response.status, 200);
  return ((await response.json()) as { session: string }).session;
}

async function hello(origin: string, session: string, accepted: boolean) {
  const socket = new WebSocket(`${origin.replace("http:", "ws:")}/api`, { origin });
  try {
    await once(socket, "open");
    const result = Promise.race([once(socket, "message"), once(socket, "close")]);
    socket.send(JSON.stringify({ op: "hello", session }));
    const [value] = await result;
    if (accepted) assert.deepEqual(JSON.parse(String(value)), { op: "hello" });
    else assert.ok(value === 4401);
  } finally {
    socket.terminate();
  }
}

test("desktop leaves a dormant browser home alone, even on reuse of its exact port", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "embedded-restart-"));
  const path = join(home, "sessions.json");
  const dormant = token();
  const original = JSON.stringify({ at: "http://127.0.0.1:15834", hashes: [hash(dormant)] });
  writeFileSync(path, original);
  writeFileSync(join(home, "index.html"), "<!doctype html>");
  let app = await start(home, 0);
  t.after(async () => {
    await app.close();
    rmSync(home, { recursive: true, force: true });
  });
  const { url } = app;
  assert.throws(() => app.signInUrl());
  const first = await signIn(url, app.embeddedTicket());
  await hello(url, first, true);
  const ticket = app.embeddedTicket();
  await hello(url, first, false);
  const current = await signIn(url, ticket);
  await hello(url, current, true);
  await app.close();
  assert.equal(readFileSync(path, "utf8"), original);

  // Model the exact bytes a prior browser-capable process could leave behind on a crash.
  const prior = JSON.stringify({ at: url, hashes: [hash(dormant)] });
  writeFileSync(path, prior);
  app = await start(home, Number(new URL(url).port));
  assert.equal(app.url, url);
  await hello(url, dormant, false);
  await hello(url, current, false);
  await hello(url, await signIn(url, app.embeddedTicket()), true);
  const page = await fetch(`${url}/signin`);
  assert.equal(page.headers.get("cache-control"), "no-store");
  assert.ok(page.headers.get("content-security-policy")?.includes(url.replace("http:", "ws:")));
  for (const route of ["/sessions.json", "/index.html?other", "/%61pp.js"]) {
    const response = await fetch(url + route);
    assert.equal(response.status, 403);
  }
  assert.equal(readFileSync(path, "utf8"), prior);
});

test("a dormant browser token cannot authenticate to desktop on a reused listener", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "embedded-dormant-"));
  writeFileSync(join(home, "index.html"), "<!doctype html>");
  let app = await start(home, 0);
  t.after(async () => {
    await app.close();
    rmSync(home, { recursive: true, force: true });
  });
  const { url } = app;
  await app.close();
  const stale = token();
  const old = JSON.stringify({ at: url, hashes: [hash(stale)] });
  writeFileSync(join(home, "sessions.json"), old);
  app = await start(home, Number(new URL(url).port));
  await hello(url, stale, false);
});

async function request(socket: WebSocket, message: object) {
  const result = Promise.race([once(socket, "message"), once(socket, "close")]);
  socket.send(JSON.stringify(message));
  const [value] = await result;
  return JSON.parse(String(value));
}

const list = { id: 1, op: "call", slot: "$devices", method: "list", input: {} };

/** Same private handshake and first call as place.mjs --devices. No browser hello. */
async function devices(url: string, bearer: string, path = "/api", origin?: string) {
  const socket = new WebSocket(url.replace("http:", "ws:") + path, {
    origin,
    headers: { Authorization: `Bearer ${bearer}` },
    followRedirects: false,
  });
  try {
    const status = await new Promise<number>((done) => {
      socket.once("open", () => done(101));
      socket.once("unexpected-response", (_, response) => {
        response.resume();
        done(response.statusCode ?? 0);
      });
      socket.on("error", () => done(0));
    });
    if (status !== 101) return status;
    assert.deepEqual(await request(socket, list), { id: 1, result: { devices: [] } });
    for (const message of [
      { ...list, method: "invite", input: { role: "frontend" } },
      { ...list, slot: "actors" },
      { ...list, input: { extra: true } },
      { sub: 1, op: "subscribe", slot: "actors", event: "changed" },
    ])
      assert.equal((await request(socket, message)).error?.code, "forbidden");
    return status;
  } finally {
    socket.terminate();
  }
}

test("only a fresh local CLI bearer without Origin can use the exact desktop API socket", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "embedded-cli-"));
  const path = join(home, "cli-token");
  const stale = token();
  writeFileSync(path, stale, { mode: 0o600 });
  writeFileSync(join(home, "index.html"), "<!doctype html>");
  let app = await start(home, 0, true);
  t.after(async () => {
    await app.close();
    rmSync(home, { recursive: true, force: true });
  });
  const { url } = app;
  const current = readFileSync(path, "utf8").trim();
  assert.ok(current && current !== stale);
  assert.equal(statSync(path).mode & 0o777, 0o600);
  assert.equal(await devices(url, stale), 401);
  assert.equal(await devices(url, current), 101);
  for (const origin of [url, "http://127.0.0.1:15834", "null"])
    assert.equal(await devices(url, current, "/api", origin), 401);
  for (const route of ["/api?other", "/api/", "/live", "/provider/hub"])
    assert.equal(await devices(url, current, route), 401);
  const headers = { Authorization: `Bearer ${current}` };
  for (const route of ["/api/code", "/provider/open", "/api/session"]) {
    const response = await fetch(url + route, { method: "POST", headers });
    assert.equal(response.status, 403);
  }
  assert.throws(() => app.signInUrl());
  await hello(url, await signIn(url, app.embeddedTicket()), true);
  await app.close();
  assert.equal(existsSync(path), false);
  app = await start(home, Number(new URL(url).port), true);
  const fresh = readFileSync(path, "utf8").trim();
  assert.ok(fresh && fresh !== current);
  assert.equal(await devices(url, current), 401);
  assert.equal(await devices(url, fresh), 101);
});

async function post(url: string, method: string, input: object) {
  const response = await fetch(`${url}/provider/${method}`, {
    method: "POST",
    redirect: "error",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(input),
  });
  if (!response.ok) return;
  return (await response.json()) as {
    session: string;
    identity: string;
    pending: string;
    code: string;
  };
}

async function enroll(app: Awaited<ReturnType<typeof start>>) {
  const { code } = app.invite("frontend");
  const reply = await post(app.url, "enroll", { role: "frontend", code });
  assert.ok(reply?.session && reply.identity);
  assert.ok(await post(app.url, "ready", { pending: reply.pending }));
  return reply;
}

test("a paired Local restart keeps its origin and identity but rejects dormant browser state", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "embedded-paired-"));
  writeFileSync(join(home, "index.html"), "<!doctype html>");
  let app = await start(home, undefined, true);
  t.after(async () => {
    await app.close();
    rmSync(home, { recursive: true, force: true });
  });
  const { url } = app;
  const { session, identity } = await enroll(app);
  await app.close();
  const old = token();
  const dormant = JSON.stringify({ at: url, hashes: [hash(old)] });
  const path = join(home, "sessions.json");
  writeFileSync(path, dormant);
  app = await start(home, undefined, true);
  assert.equal(app.url, url);
  await hello(url, old, false);
  const opened = await post(url, "open", { session, embedded: true });
  assert.ok(opened?.code);
  const view = await signIn(url, opened.code);
  await hello(url, view, true);
  assert.ok((await enroll(app)).identity === identity);
  const socket = new WebSocket(`${url.replace("http:", "ws:")}/api`, {
    headers: { Authorization: `Bearer ${readFileSync(join(home, "cli-token"), "utf8").trim()}` },
  });
  try {
    await once(socket, "open");
    const rows = (await request(socket, list)).result.devices;
    assert.equal(rows.length, 2);
    const revoke = { ...list, method: "revoke", input: { id: rows[0].id } };
    assert.deepEqual(await request(socket, revoke), { id: 1, result: {} });
    assert.equal((await request(socket, list)).result.devices.length, 1);
  } finally {
    socket.terminate();
  }
  await hello(url, view, false);
  assert.ok(!(await post(url, "open", { session, embedded: true })));
  assert.equal(readFileSync(path, "utf8"), dormant);
});

test("an occupied paired port and ambiguous or nonlocal records fail without rewriting the ledger", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "embedded-conflict-"));
  writeFileSync(join(home, "index.html"), "<!doctype html>");
  const app = await start(home, undefined, true);
  t.after(async () => {
    await app.close();
    rmSync(home, { recursive: true, force: true });
  });
  await enroll(app);
  await enroll(app);
  await app.close();
  const path = join(home, "devices.json");
  const before = readFileSync(path, "utf8");
  const refuse = async () => {
    await assert.rejects(async () => {
      const other = await start(home, undefined, true);
      await other.close();
    });
  };
  const blocker = createServer();
  blocker.listen(Number(new URL(app.url).port), "127.0.0.1");
  await once(blocker, "listening");
  try {
    await refuse();
    assert.ok(readFileSync(path, "utf8") === before);
    // Without registrations a browser preference alone cannot pin the occupied address.
    writeFileSync(path, "[]");
    writeFileSync(join(home, "sessions.json"), JSON.stringify({ at: app.url, hashes: [] }));
    const fresh = await start(home, undefined, true);
    assert.notEqual(fresh.url, app.url);
    await fresh.close();
  } finally {
    await new Promise<void>((resolve) => blocker.close(() => resolve()));
  }
  for (const changed of [
    before.replace(app.url, "http://127.0.0.1:15834"),
    before.replaceAll(app.url, "https://coordinator.example"),
    before.replaceAll(app.url, "http://127.0.0.1:7731"),
  ]) {
    writeFileSync(path, changed);
    await refuse();
    assert.ok(readFileSync(path, "utf8") === changed);
  }
});
