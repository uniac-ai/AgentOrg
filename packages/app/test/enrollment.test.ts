import assert from "node:assert/strict";
import { generateKeyPairSync, sign } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import test from "node:test";
import { checkDesktopHome, configOf, coordinatorOptions } from "../src/config.ts";
import { openDashboard, PairingError, pair } from "../src/enrollment.ts";
import { folders } from "./distribution-folders.ts";

// All transport calls terminate here. No provider, login or socket.
function setup(t: test.TestContext) {
  const home = mkdtempSync(join(tmpdir(), "pairing-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const coordinator = "https://coordinator.invalid";
  const config = { home, coordinator, mode: "connect" as const };
  const keys = generateKeyPairSync("ed25519");
  const identity = keys.publicKey.export({ type: "spki", format: "der" }).toString("base64url");
  const provider = {
    chatgpt: { actorId: "model", credential: "fixture" },
    executor: { actorId: "worker", credential: "fixture" },
  };
  const calls: string[] = [];
  const used = new Set<string>();
  const state = {
    rotated: false,
    failReady: false,
    wrongRole: false,
    loseAck: false,
    offline: false,
    outcome: "active",
    onReady: () => {},
    onOpen: () => {},
    embedded: false,
    presentation: {} as Record<string, unknown>,
    supportsComputer: false,
    computer: undefined as { actorId: string; credential: string } | undefined,
    challenge: undefined as string | undefined,
    revokedComputer: false,
    retired: 0,
    revoked: false,
  };
  const request: typeof fetch = async (url, options) => {
    assert.equal(options?.method, "POST");
    assert.equal(options.redirect, "error");
    assert.equal(options.cache, "no-store");
    assert.deepEqual(options.headers, { "Content-Type": "application/json" });
    const { origin, pathname, search } = new URL(String(url));
    assert.equal(origin, coordinator);
    assert.equal(search, "");
    const input = JSON.parse(String(options.body));
    calls.push(pathname);
    if (pathname === "/provider/enroll") {
      assert.equal(input.computer, state.supportsComputer ? true : undefined);
      if (used.has(input.code)) return new Response(null, { status: 403 });
      used.add(input.code);
      const role = state.wrongRole ? "desktop" : input.role;
      return Response.json({
        identity,
        pending: `${input.code}-pending`,
        ...(role === "frontend" ? {} : provider),
        ...(role === "provider" ? {} : { session: "owner" }),
        computer: state.computer,
      });
    }
    if (pathname === "/provider/identity") {
      if (input.actorId) {
        assert.equal(input.actorId, state.computer?.actorId);
        assert.match(input.nonce, /^[A-Za-z0-9_-]{43}$/);
        state.challenge = input.nonce;
      }
      const data = Buffer.from(JSON.stringify([origin, input.nonce]));
      const key = state.rotated ? generateKeyPairSync("ed25519").privateKey : keys.privateKey;
      return Response.json({ signature: sign(null, data, key).toString("base64url") });
    }
    if (pathname === "/provider/computer") {
      assert(state.challenge);
      assert.deepEqual(input, { ...state.computer, nonce: state.challenge });
      state.challenge = undefined;
      return state.revokedComputer
        ? new Response(null, { status: 403 })
        : Response.json({ manager: "fixture-manager" });
    }
    if (pathname === "/provider/open") {
      assert.deepEqual(
        input,
        state.embedded ? { session: "owner", embedded: true } : { session: "owner" },
      );
      state.onOpen();
      return state.revoked
        ? new Response(null, { status: 403 })
        : Response.json({ code: "short", ...state.presentation });
    }
    if (pathname === "/provider/retire") {
      assert.deepEqual(input, { code: "short" });
      state.retired++;
      return Response.json({});
    }
    if (pathname === "/provider/resolve") {
      if (state.offline) throw new Error();
      assert(used.has(input.pending.replace(/-pending$/, "")));
      return Response.json({ state: state.failReady ? "absent" : state.outcome });
    }
    assert.equal(pathname, "/provider/ready");
    assert(used.has(input.pending.replace(/-pending$/, "")));
    state.onReady();
    if (state.loseAck) throw new Error();
    return state.failReady ? new Response(null, { status: 403 }) : Response.json({});
  };
  return { config, calls, request, state };
}

test("fresh desktop enrollment registers once, then verifies identity before reuse", async (t) => {
  const { config, calls, request, state } = setup(t);
  const fresh = await pair(config, "first", request);
  assert(fresh.provider && fresh.open);
  assert.deepEqual(calls, ["/provider/enroll"]);
  await fresh.ready();
  const again = await pair(config, undefined, request);
  assert.equal(again.provider?.executor.actorId, "worker");
  await again.ready();
  assert(again.open);
  await again.open();
  assert.deepEqual(calls, [
    "/provider/enroll",
    "/provider/ready",
    "/provider/identity",
    "/provider/identity",
    "/provider/open",
  ]);
  calls.length = 0;
  await assert.rejects(
    pair({ ...config, coordinator: "https://other.invalid" }, undefined, request),
    PairingError,
  );
  assert.deepEqual(calls, []);
  state.rotated = true;
  await assert.rejects(pair(config, undefined, request), PairingError);
  assert.deepEqual(calls, ["/provider/identity"]);
});

test("Connect can precede Local and return without changing either home on Local reopen", async (t) => {
  const { config, request, calls, state } = setup(t);
  const { root, version } = folders(t);
  const home = realpathSync.native(config.home);
  const local = configOf({ mode: "local", home });
  const connect = { ...config, home };
  const support = { computer: true } as const;
  state.supportsComputer = true;
  state.computer = { actorId: "root", credential: "fixture-root" };
  checkDesktopHome(home, false);
  const paired = await pair(connect, "first", request, undefined, support);
  await paired.ready();
  checkDesktopHome(home, true);
  const folder = coordinatorOptions(local, root, version).home;
  assert.equal(folder, join(home, "coordinator"));
  writeFileSync(join(folder, "prior"), "local");
  for (const child of ["provider", "computer"]) mkdirSync(join(home, child), { mode: 0o700 });
  checkDesktopHome(home, false);
  const again = await pair(connect, undefined, request, undefined, support);
  await again.ready();
  assert.equal(again.root, paired.root);
  assert(again.computer);
  assert.deepEqual(calls, ["/provider/enroll", "/provider/ready", "/provider/identity"]);
  checkDesktopHome(home, true);
  assert.equal(coordinatorOptions(local, root, version).home, folder);
  assert.equal(readFileSync(join(folder, "prior"), "utf8"), "local");
});

test("desktop support alone never grants a computer or upgrades a previous pairing", async (t) => {
  const { config, request, state, calls } = setup(t);
  const opts = { computer: true } as const;
  const old = await pair(config, "old", request);
  await old.ready();
  assert.equal((await pair(config, undefined, request, undefined, opts)).computer, undefined);
  state.supportsComputer = true;
  const plain = await pair(config, "plain", request, undefined, opts);
  await plain.ready();
  assert.equal(plain.computer, undefined);
  assert(!calls.includes("/provider/computer"));
});

test("a dormant computer requires a fresh pinned challenge after each root hello", async (t) => {
  const { config, request, state, calls } = setup(t);
  const signal = new AbortController().signal;
  const opts = { computer: true } as const;
  state.supportsComputer = true;
  state.computer = { actorId: "root", credential: "fixture-root" };
  const device = await pair(config, "explicit", request, signal, opts);
  assert(device.computer);
  await assert.rejects(device.computer(signal));
  await device.ready();
  assert.deepEqual(calls, ["/provider/enroll", "/provider/ready"]);
  assert(!JSON.stringify(device.provider).includes("root"));
  const resumed = await pair(config, undefined, request, signal, opts);
  await resumed.ready();
  assert(resumed.computer);
  calls.length = 0;
  const attempt = await resumed.computer(signal);
  assert.equal(attempt.actorId, "root");
  assert.deepEqual(calls, ["/provider/identity"]);
  assert.equal(await attempt.register(), "fixture-manager");
  await assert.rejects(attempt.register());
  assert.deepEqual(calls, ["/provider/identity", "/provider/identity", "/provider/computer"]);
  const late = await resumed.computer(signal);
  state.rotated = true;
  await assert.rejects(late.register());
  await assert.rejects(resumed.computer(signal));
  assert.equal(calls.filter((path) => path === "/provider/computer").length, 1);
});

test("a lost completion and separate computer revocation preserve the selected chat pair", async (t) => {
  const { config, request, state, calls } = setup(t);
  const signal = new AbortController().signal;
  const opts = { computer: true } as const;
  state.supportsComputer = true;
  state.computer = { actorId: "root", credential: "fixture-root" };
  const fresh = await pair(config, "explicit", request, signal, opts);
  state.loseAck = state.offline = true;
  await assert.rejects(fresh.ready());
  state.revokedComputer = true;
  state.offline = false;
  const recovered = await pair(config, "unused", request, signal, opts);
  assert.equal(recovered.root, fresh.root);
  await recovered.ready();
  assert(recovered.computer && recovered.open);
  const attempt = await recovered.computer(signal);
  await assert.rejects(attempt.register());
  await assert.rejects(attempt.register());
  await recovered.open();
  assert.equal(calls.filter((path) => path === "/provider/enroll").length, 1);
  assert.equal(calls.filter((path) => path === "/provider/computer").length, 1);
  rmSync(join(recovered.root, "computer", "actor"));
  const again = await pair(config, undefined, request, signal, opts);
  await again.ready();
  assert(again.computer && again.provider && again.open);
  await assert.rejects(again.computer(signal));
  await again.open();
});

test("a detached dashboard checks the identity again before handing over owner access", async (t) => {
  const { config, calls, state, request } = setup(t);
  const page = await pair({ ...config, mode: "frontend" }, "first", request);
  assert(page.open);
  assert.equal(page.embedded, undefined);
  await page.ready();
  await page.open();
  calls.length = 0;
  state.rotated = true;
  await assert.rejects(page.open(), PairingError);
  assert.deepEqual(calls, ["/provider/identity"]);
});

test("a desktop adapter retires only its own confirmed embedded request", async (t) => {
  const { config, request, state, calls } = setup(t);
  const shutdown = new AbortController();
  const page = await pair(config, "first", request, shutdown.signal);
  await page.ready();
  const view = page.embedded;
  assert(view);
  state.embedded = true;
  calls.length = 0;
  assert.deepEqual(await view.open(), { code: "short" });
  await assert.rejects(view.open(), PairingError);
  shutdown.abort();
  await Promise.all([view.close(), view.close()]);
  assert.equal(state.retired, 1);
  assert.deepEqual(calls, [
    "/provider/identity",
    "/provider/open",
    "/provider/identity",
    "/provider/retire",
  ]);
});

test("only an authenticated embedded Open presents a Mac label, also on reconnect", async (t) => {
  const { config, request, state } = setup(t);
  state.supportsComputer = true;
  const opts = { computer: true } as const;
  const first = await pair(config, "first", request, undefined, opts);
  await first.ready();
  assert(first.embedded && first.open);
  state.presentation = { label: "Mac · 7B42A1" };
  await assert.rejects(first.open(), PairingError);
  state.embedded = true;
  const reply = await first.embedded.open();
  assert.deepEqual(reply, { code: "short", label: "Mac · 7B42A1" });
  assert.ok(Object.isFrozen(reply));
  await first.embedded.close();
  for (const presentation of [state.presentation, {}]) {
    state.presentation = presentation;
    const saved = await pair(config, undefined, request, undefined, opts);
    assert.equal(saved.root, first.root);
    await saved.ready();
    assert(saved.embedded);
    assert.deepEqual(await saved.embedded.open(), { code: "short", ...presentation });
    await saved.embedded.close();
  }
  assert.equal(state.retired, 3);
});

test("a malformed label cannot escape or prevent retirement of the issued code", async (t) => {
  const { config, request, state } = setup(t);
  state.supportsComputer = true;
  state.embedded = true;
  const invalid = [null, 1, {}, "", "Mac · abcdef", "Mac · ABCDE", "Mac · ABCDEF\n"];
  invalid.push(`Mac · ${"F".repeat(33)}`);
  const replies = [...invalid.map((label) => ({ label })), { label: "Mac · ABCDEF", extra: 1 }];
  for (const [i, presentation] of replies.entries()) {
    state.presentation = presentation;
    const page = await pair(config, String(i), request, undefined, { computer: true });
    await page.ready();
    assert(page.embedded);
    await assert.rejects(page.embedded.open(), PairingError);
    await page.embedded.close();
    assert.equal(state.retired, i + 1);
  }
});

test("closing during issuance retires a delayed reply without handing off a ticket", async (t) => {
  const { config, request, state } = setup(t);
  const shutdown = new AbortController();
  const page = await pair(config, "first", request, shutdown.signal);
  await page.ready();
  assert(page.embedded);
  state.embedded = true;
  state.onOpen = () => shutdown.abort();
  await assert.rejects(page.embedded.open());
  await page.embedded.close();
  assert.equal(state.retired, 1);
});

test("a different coordinator never receives a retirement proof", async (t) => {
  const { config, request, state, calls } = setup(t);
  const page = await pair(config, "first", request);
  await page.ready();
  assert(page.embedded);
  state.embedded = true;
  await page.embedded.open();
  state.rotated = true;
  calls.length = 0;
  await assert.rejects(page.embedded.close(), PairingError);
  assert.deepEqual(calls, ["/provider/identity"]);
  assert.equal(state.retired, 0);
});

test("an unknown origin needs an invitation and a refused attempt preserves the previous origin", async (t) => {
  const { config, request } = setup(t);
  const first = await pair(config, "first", request);
  await first.ready();
  const other = { ...config, coordinator: "https://other.invalid" };
  const attempts: string[] = [];
  const refuse: typeof fetch = async (url) => {
    attempts.push(String(url));
    return new Response(null, { status: 403 });
  };
  // The desktop omits a blank code. Direct callers may also pass an empty string.
  for (const code of [undefined, ""]) await assert.rejects(pair(other, code, refuse), PairingError);
  assert.deepEqual(attempts, []);
  await assert.rejects(pair(other, "another", refuse), PairingError);
  await assert.rejects(pair(other, undefined, refuse), PairingError);
  assert.deepEqual(attempts, [`${other.coordinator}/provider/enroll`]);
  assert.equal((await pair(config, undefined, request)).root, first.root);
});

test("only a successful new invitation selects a new private home at the same origin", async (t) => {
  const { config, request, state } = setup(t);
  const first = await pair(config, "one", request);
  await first.ready();
  await assert.rejects(pair(config, "one", request), PairingError);
  const failed = await pair(config, "two", request);
  state.failReady = true;
  await assert.rejects(failed.ready(), PairingError);
  assert.equal((await pair(config, undefined, request)).root, first.root);
  state.failReady = false;
  const second = await pair(config, "three", request);
  await second.ready();
  assert.notEqual(second.root, first.root);
  assert(existsSync(join(first.root, "owner")));
  assert.equal((await pair(config, undefined, request)).root, second.root);
});

for (const mode of ["provider", "frontend"] as const) {
  test(`independent ${mode} keeps only its authority`, async (t) => {
    const { config, calls, request } = setup(t);
    const options = { ...config, mode };
    const fresh = await pair(options, "first", request);
    await fresh.ready();
    const again = await pair(options, undefined, request);
    assert.equal(!!again.provider, mode === "provider");
    assert.equal(!!again.open, mode === "frontend");
    assert.equal(calls.filter((path) => path === "/provider/ready").length, 1);
    await assert.rejects(
      pair({ ...options, home: join(config.home, "new") }, "first", request),
      PairingError,
    );
  });

  test(`a desktop reply to a ${mode} claim is refused`, async (t) => {
    const { config, request, state } = setup(t);
    state.wrongRole = true;
    await assert.rejects(pair({ ...config, mode }, "first", request), PairingError);
  });
}

test("failed initial registration leaves no resumable owner or provider", async (t) => {
  const { config, request, state, calls } = setup(t);
  const fresh = await pair(config, "first", request);
  state.failReady = true;
  await assert.rejects(fresh.ready(), PairingError);
  await assert.rejects(pair(config, undefined, request), PairingError);
  assert.deepEqual(calls, [
    "/provider/enroll",
    "/provider/ready",
    "/provider/identity",
    "/provider/resolve",
  ]);
});

test("activation waits for the complete private device and keeps the old selection until confirmed", async (t) => {
  const { config, request, state } = setup(t);
  const previous = await pair(config, "old", request);
  await previous.ready();
  const candidate = await pair(config, "new", request);
  const current = join(dirname(previous.root), "current");
  const selected = () => JSON.parse(readFileSync(current, "utf8"));
  let prepared = false;
  state.onReady = () => {
    prepared =
      selected() === basename(previous.root) &&
      ["target", "provider/actors", "owner/access"].every((path) =>
        existsSync(join(candidate.root, path)),
      );
  };
  await candidate.ready();
  assert(prepared);
  assert.equal(selected(), basename(candidate.root));
  assert(existsSync(previous.root));
});

test("failure writing a fresh device never requests activation or replaces the prior device", async (t) => {
  const { config, request, calls } = setup(t);
  const old = await pair(config, "old", request);
  await old.ready();
  const candidate = await pair(config, "new", request);
  mkdirSync(join(candidate.root, "target"));
  calls.length = 0;
  await assert.rejects(candidate.ready(), PairingError);
  assert.deepEqual(calls, []);
  assert.equal((await pair(config, undefined, request)).root, old.root);
});

test("an active outcome resolves a lost acknowledgement without repeating registration", async (t) => {
  const { config, request, state, calls } = setup(t);
  const candidate = await pair(config, "once", request);
  state.loseAck = true;
  await candidate.ready();
  await candidate.ready();
  assert.deepEqual(calls, [
    "/provider/enroll",
    "/provider/ready",
    "/provider/identity",
    "/provider/resolve",
  ]);
  assert.equal((await pair(config, undefined, request)).root, candidate.root);
});

test("ambiguous frontend activation waits for its pinned coordinator on the next start", async (t) => {
  const { config, request, state, calls } = setup(t);
  const options = { ...config, mode: "frontend" as const };
  const candidate = await pair(options, "page", request);
  state.loseAck = true;
  state.offline = true;
  await assert.rejects(candidate.ready(), PairingError);
  calls.length = 0;
  state.offline = false;
  state.rotated = true;
  await assert.rejects(pair(options, undefined, request), PairingError);
  assert.deepEqual(calls, ["/provider/identity"]);
  state.rotated = false;
  const resumed = await pair(options, "another", request);
  await resumed.ready();
  assert.equal(resumed.root, candidate.root);
  assert(!calls.includes("/provider/ready") && !calls.includes("/provider/enroll"));
});

for (const paused of ["exchange", "import"]) {
  test(`closing during dashboard ${paused} prevents a late browser call`, async () => {
    const shutdown = new AbortController();
    let resume!: () => void;
    const delayed = new Promise<void>((resolve) => {
      resume = resolve;
    });
    let pause!: () => void;
    const entered = new Promise<void>((resolve) => {
      pause = resolve;
    });
    let calls = 0;
    const opening = openDashboard(
      shutdown.signal,
      async () => {
        if (paused === "exchange") {
          pause();
          await delayed;
        }
        return "fixture";
      },
      async () => {
        if (paused === "import") {
          pause();
          await delayed;
        }
        return {
          openBrowser: async () => {
            calls++;
            return true;
          },
        };
      },
    );
    await entered;
    shutdown.abort();
    resume();
    assert.equal(await opening, false);
    assert.equal(calls, 0);
  });
}

test("a pending claim blocks another attempt until expiry, then leaves the prior device usable", async (t) => {
  const { config, request, state, calls } = setup(t);
  const old = await pair(config, "old", request);
  await old.ready();
  const candidate = await pair(config, "new", request);
  state.loseAck = true;
  state.outcome = "pending";
  await assert.rejects(candidate.ready(), PairingError);
  calls.length = 0;
  await assert.rejects(pair(config, "another", request), PairingError);
  assert.deepEqual(calls, ["/provider/identity", "/provider/resolve"]);
  state.outcome = "absent";
  assert.equal((await pair(config, undefined, request)).root, old.root);
});

test("only one competing candidate can request activation", async (t) => {
  const { config, request, calls } = setup(t);
  const a = await pair(config, "first", request);
  const b = await pair(config, "second", request);
  const results = await Promise.allSettled([a.ready(), b.ready()]);
  assert.deepEqual(
    results.map((result) => result.status),
    ["fulfilled", "rejected"],
  );
  assert.equal(calls.filter((path) => path === "/provider/ready").length, 1);
  assert.equal((await pair(config, undefined, request)).root, a.root);
});

test("a failed local promotion can finish on restart without replaying ready", async (t) => {
  const { config, request, state, calls } = setup(t);
  const fresh = await pair(config, "one", request);
  const current = join(dirname(fresh.root), "current");
  state.onReady = () => {
    mkdirSync(current);
  };
  await assert.rejects(fresh.ready(), PairingError);
  rmSync(current, { recursive: true });
  const resumed = await pair(config, undefined, request);
  await resumed.ready();
  assert.equal(resumed.root, fresh.root);
  assert.equal(calls.filter((path) => path === "/provider/ready").length, 1);
});

test("shutdown before enrollment or activation cannot start a new operation", async (t) => {
  const { config, calls, request } = setup(t);
  const stop = new AbortController();
  const candidate = await pair(config, "first", request, stop.signal);
  stop.abort();
  await assert.rejects(candidate.ready());
  await assert.rejects(pair(config, "next", request, stop.signal));
  assert.deepEqual(calls, ["/provider/enroll"]);
  assert(!existsSync(join(candidate.root, "target")));
});

test("shutdown while ready is in flight leaves the staged device for authenticated recovery", async (t) => {
  const { config, calls, request, state } = setup(t);
  const old = await pair(config, "prior", request);
  await old.ready();
  const stop = new AbortController();
  const next = await pair(config, "next", request, stop.signal);
  state.onReady = () => stop.abort();
  calls.length = 0;
  await assert.rejects(next.ready());
  assert.deepEqual(calls, ["/provider/ready"]);
  const current = join(dirname(old.root), "current");
  assert.equal(JSON.parse(readFileSync(current, "utf8")), basename(old.root));
  const resumed = await pair(config, undefined, request);
  assert.equal(resumed.root, next.root);
  assert.deepEqual(calls.slice(1, 3), ["/provider/identity", "/provider/resolve"]);
});

test("a dashboard exchange failure retains enrollment for an exact-origin retry and respects revocation", async (t) => {
  const { config, request, state, calls } = setup(t);
  const fresh = await pair(config, "one", request);
  await fresh.ready();
  assert(fresh.open);
  state.revoked = true;
  await assert.rejects(fresh.open(), PairingError);
  const again = await pair(config, undefined, request);
  await again.ready();
  assert(again.open);
  await assert.rejects(again.open(), PairingError);
  state.revoked = false;
  await again.open();
  assert.equal(calls.filter((path) => path === "/provider/enroll").length, 1);
});
