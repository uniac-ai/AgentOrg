import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import test from "node:test";
import { runInNewContext } from "node:vm";
import type { WebSocket } from "ws";
import { ownerSockets } from "../src/pairing.js";
import { SignIn } from "../src/signin.js";

const local = "http://127.0.0.1:14001";
const other = "http://127.0.0.1:14002";

test("an embedded ticket is single use, origin bound and never restored", () => {
  let now = 0;
  let written: string[] = [];
  const kept = { read: () => written, write: (hashes: string[]) => (written = hashes) };
  const auth = new SignIn({ now: () => now, kept });
  const ordinary = auth.redeem(auth.code());
  const expired = auth.embeddedCode(local);
  now = 60_000;
  assert.equal(auth.redeem(expired, local), undefined);
  const ticket = auth.embeddedCode(local);
  assert.ok(/^[\w-]{43}$/.test(ticket));
  assert.equal(auth.redeem(ticket, other), undefined);
  assert.equal(auth.redeem(ticket), undefined);
  const session = auth.redeem(ticket, local);
  assert.ok(session && auth.isSession(session, local));
  assert.equal(auth.redeem(ticket, local), undefined);
  assert.equal(auth.isSession(session, other), false);
  assert.equal(auth.isSession(session), false);
  const again = new SignIn({ kept });
  assert.equal(again.isSession(session, local), false);
  assert.equal(again.isSession(ordinary), true);
  assert.equal(written.length, 1);
});

test("replacing or retiring an embedded view cuts both pipes and spares other owners", () => {
  const auth = new SignIn({ active: () => true });
  const sockets = ownerSockets(auth);
  let ended = 0;
  function open(session: unknown) {
    const ws = Object.assign(new EventEmitter(), { terminate: () => ended++ });
    assert.ok(sockets.admit(ws as unknown as WebSocket, session, local));
  }
  const pending = auth.embeddedCode(local);
  const code = auth.embeddedCode(local);
  assert.equal(auth.redeem(pending, local), undefined);
  const session = auth.redeem(code, local);
  open(session);
  open(session);
  open(auth.redeem(auth.code()));
  const remote = auth.embeddedCode(local, "device");
  open(auth.redeem(remote, local));
  const next = auth.embeddedCode(local);
  assert.equal(ended, 2);
  assert.equal(auth.isSession(session, local), false);
  auth.retireEmbedded(code);
  const fresh = auth.redeem(next, local);
  open(fresh);
  auth.retireEmbedded(remote);
  assert.equal(ended, 3);
  assert.equal(auth.isSession(fresh, local), true);
  auth.retireEmbedded(next);
  assert.equal(ended, 4);
  assert.equal(auth.isSession(fresh, local), false);
});

test("bare loopback bootstrap exchanges one typed argument without a link or native return data", async () => {
  const script = readFileSync(new URL("../../static/signin.js", import.meta.url), "utf8");
  const auth = new SignIn();
  let exchanges = 0;
  let stored = false;
  let page = "/signin";
  function frame(origin: string, path: string, top = true) {
    const window = {} as { agentorgSignIn?: (ticket: string) => Promise<boolean> };
    runInNewContext(script, {
      window,
      top: top ? window : {},
      document: { getElementById: () => ({}) },
      location: Object.assign(new URL(path, origin), { replace: (path: string) => (page = path) }),
      history: { replaceState() {} },
      localStorage: {
        setItem(key: string, session: string) {
          stored = key === "agentorg.session" && auth.isSession(session, local);
        },
      },
      async fetch(path: string, request: RequestInit) {
        exchanges++;
        assert.equal(path, "/api/session");
        assert.equal(request.redirect, "error");
        assert.equal(request.credentials, "omit");
        const session = auth.redeem(JSON.parse(String(request.body)).code, local);
        return { ok: !!session, json: () => ({ session }) };
      },
    });
    return window;
  }
  assert.equal(frame("https://elsewhere.example", "/signin").agentorgSignIn, undefined);
  assert.equal(frame(local, "/signin?wrong").agentorgSignIn, undefined);
  assert.equal(frame(local, "/signin", false).agentorgSignIn, undefined);
  const view = frame(local, page);
  const use = view.agentorgSignIn;
  assert.ok(use);
  assert.equal(await use(auth.embeddedCode(local)), true);
  assert.equal(view.agentorgSignIn, undefined);
  assert.equal(await use(auth.embeddedCode(local)), false);
  assert.equal(exchanges, 1);
  assert.ok(stored);
  assert.equal(page, "/");
});

test("a paired owner's replacement retires its own view and leaves the other owner connected", () => {
  const auth = new SignIn({ active: () => true });
  const sockets = ownerSockets(auth);
  const ended: string[] = [];
  function open(name: string, device: string) {
    const code = auth.embeddedCode(local, device);
    const session = auth.redeem(code, local);
    const ws = Object.assign(new EventEmitter(), { terminate: () => ended.push(name) });
    assert.ok(sockets.admit(ws as unknown as WebSocket, session, local));
    return { session, code };
  }
  const a = open("old", "a");
  const b = open("other", "b");
  const next = open("fresh", "a");
  auth.retireEmbedded(a.code);
  assert.deepEqual(ended, ["old"]);
  assert.ok(!auth.isSession(a.session, local));
  assert.ok(auth.isSession(next.session, local));
  assert.ok(auth.isSession(b.session, local));
  auth.retireView("a");
  assert.deepEqual(ended, ["old", "fresh"]);
  assert.ok(auth.isSession(b.session, local));
});
