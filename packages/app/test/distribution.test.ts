// Resolve the lazy local startup imports to these inert stand-ins.
import assert from "node:assert/strict";
import { generateKeyPairSync, sign } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { join } from "node:path";
import test from "node:test";
import type { AgentsKit } from "@agentorg/agent-provider";
import { PairingError, startDistribution } from "../src/distribution.ts";
import { type Authority, folderControl } from "../src/folder-control.ts";
import { folders } from "./distribution-folders.ts";

function channel() {
  let end!: () => void;
  const closed = new Promise<void>((resolve) => {
    end = resolve;
  });
  return { closed, end };
}

function fixture(t: test.TestContext) {
  const { home: folder, frontend } = folders(t);
  mkdirSync(folder, { mode: 0o700 });
  const home = realpathSync.native(folder);
  const imports = [
    "@agentorg/coordinator",
    "@agentorg/agent-provider",
    "@agentorg/person-cli/browser",
    "./frontend.ts",
    "./frontend.js",
  ];
  const hooks = registerHooks({
    resolve(name, context, next) {
      if (imports.includes(name)) return { shortCircuit: true, url: import.meta.url };
      return next(name, context);
    },
  });
  t.after(() => hooks.deregister());
  return {
    config: { mode: "local" as const, name: "Desk", home, frontend },
    chatgpt: channel(),
    executor: channel(),
    computer: channel(),
    computerStops: 0,
    folderStarts: 0,
    folderStops: 0,
    pageStops: 0,
    embeddedOnly: undefined as boolean | undefined,
    provider: undefined as AgentsKit | undefined,
    placement: [] as string[],
    labels: [] as string[],
    admitted: false,
    stopped: 0,
  };
}
let state: ReturnType<typeof fixture>;

export function openBrowser() {
  assert.fail("No dashboard requested");
}

export async function serveFrontend() {
  return {
    url: "http://127.0.0.1:41500",
    embeddedTicket(code: string) {
      assert.equal(code, "upstream");
      return "local";
    },
    signInUrl: () => assert.fail("No browser link"),
    async close() {
      state.pageStops++;
    },
  };
}

type Stop = () => Promise<void>;
export function programKit(_: unknown, { root }: { root: string }) {
  assert.equal(root, join(state.config.home, "provider"));
  assert.deepEqual(readdirSync(root), []);
  // An ordinary retained identity must never stand in for the placement callback.
  return {
    hubUrl: "fixture",
    dirOf: (name: string) => join(root, name),
    programLog: { info() {}, warn() {}, error() {} },
    attempt: <T>(_: string, run: () => Promise<T>) => run(),
    closers: [] as Stop[],
    call: () => assert.fail("Unexpected person call"),
    personSlot: () => assert.fail("Unexpected person slot"),
    firstIdentity: () => false,
    identity: async (actorId: string) => ({ actorId, credential: "retained" }),
  };
}

export async function startAgents(kit: AgentsKit) {
  state.provider = kit;
  kit.closers.push(async () => {
    state.stopped++;
  });
  const model = await kit.identity("chatgpt", "Model", []);
  const worker = await kit.identity("executor", "Worker", []);
  const closed = Promise.race([state.chatgpt.closed, state.executor.closed]);
  return { chatgpt: model.actorId, executor: worker.actorId, closed };
}

type Placement = {
  startLocalProvider(
    kit: object,
    start: (identity: AgentsKit["identity"]) => Promise<unknown>,
  ): Promise<void>;
};
type Provider = (coordinator: { closers: Stop[] }, placement: Placement) => Promise<void>;
export async function startCoordinator({
  startProvider,
  embeddedOnly,
  port,
  workFolders,
  provideLocalComputer,
}: {
  startProvider: Provider;
  embeddedOnly?: boolean;
  port?: number;
  workFolders?: true;
  provideLocalComputer?: (control: NonNullable<Authority["local"]>) => void;
}) {
  state.embeddedOnly = embeddedOnly;
  if (embeddedOnly) assert.equal(port, undefined);
  assert.equal(!!provideLocalComputer, !!workFolders);
  if (provideLocalComputer) {
    assert(embeddedOnly);
    let connector: { close(): Promise<void> } | undefined;
    provideLocalComputer({
      async activate(start, signal) {
        state.folderStarts++;
        connector = await start({
          actorId: "fixture",
          credential: "fixture",
          hubUrl: "inert",
          ready: () => !signal.aborted,
          signal,
        });
      },
      async withdraw() {
        state.folderStops++;
        await connector?.close();
      },
    });
  }
  const closers: Stop[] = [];
  const host = channel();
  const close = async () => {
    for (const stop of closers) await stop();
    host.end();
  };
  try {
    await startProvider(
      { closers },
      {
        async startLocalProvider(kit, start) {
          state.placement = Object.keys(kit);
          const actors = await start(async (key, title) => {
            state.labels.push(title);
            return { actorId: key, credential: "fixture" };
          });
          assert.deepEqual(actors, { chatgpt: "chatgpt", executor: "executor" });
          state.admitted = true;
        },
      },
    );
  } catch (error) {
    await close();
    throw error;
  }
  return {
    closed: host.closed.then(() => ({ lost: false })),
    close,
    embeddedTicket: () => "fixture",
    signInUrl: () => assert.fail("No browser handoff"),
  };
}

async function startDesktopComputer(options: { home: string; signal: AbortSignal }) {
  assert.deepEqual(Object.keys(options).sort(), ["home", "signal"]);
  assert.equal(options.home, state.config.home);
  options.signal.throwIfAborted();
  return {
    closed: state.computer.closed,
    async attach() {
      const link = channel();
      return { closed: link.closed, close: async () => link.end() };
    },
    async close() {
      state.computerStops++;
      state.computer.end();
    },
  };
}

test("a hosted Local restart requires embedded-only startup and leaves old browser data alone", async (t) => {
  state = fixture(t);
  const root = join(state.config.home, "coordinator");
  mkdirSync(root, { recursive: true, mode: 0o700 });
  writeFileSync(join(root, ".agentorg-coordinator"), "1\n", { mode: 0o600 });
  const saved = join(root, "sessions.json");
  const prior = JSON.stringify({ at: "http://127.0.0.1:7731", hashes: [] });
  writeFileSync(saved, prior);
  const app = await startDistribution(state.config, {
    native: { startDesktopComputer, folderControl },
  });
  t.after(() => app.close());
  assert.equal(state.embeddedOnly, true);
  assert.equal(await app.open(), false);
  assert(app.embeddedTicket);
  const local = await app.embeddedTicket();
  assert.deepEqual(local, { ticket: "fixture" });
  assert.ok(Object.isFrozen(local));
  assert(app.folders);
  assert.equal(await app.folders.request("status"), "off");
  assert.equal(state.folderStarts, 0);
  assert.equal(await app.folders.request("on"), "on");
  assert.equal(await app.folders.request("off"), "off");
  assert.equal(await app.folders.request("on"), "on");
  state.computer.end();
  await app.folders.lost;
  assert.equal(state.folderStarts, 2);
  assert.equal(state.folderStops, 2);
  assert.equal(await app.folders.request("status"), "unavailable");
  assert.equal(state.stopped, 0);
  await app.close();
  assert.deepEqual(await app.closed, { lost: false });
  await assert.rejects(app.embeddedTicket());
  assert.equal(state.computerStops, 1);
  assert.equal(state.stopped, 1);
  assert.equal(readFileSync(saved, "utf8"), prior);
});

test("an incomplete native host cannot fall back to a browser or start programs", async (t) => {
  state = fixture(t);
  const host = { startDesktopComputer, folderControl };
  const incomplete: Partial<typeof host>[] = [{}, { startDesktopComputer }, { folderControl }];
  for (const native of incomplete) {
    await assert.rejects(
      startDistribution(state.config, { native: native as typeof host }),
      PairingError,
    );
  }
  assert.deepEqual(readdirSync(state.config.home), []);
  assert.equal(state.admitted, false);
});

test("the reserved desktop port is refused before startup, setup or pairing", async (t) => {
  state = fixture(t);
  const { home } = state.config;
  const native = { startDesktopComputer, folderControl };
  await assert.rejects(
    startDistribution({ ...state.config, frontend: home, port: 7731 }, { native }),
    PairingError,
  );
  await assert.rejects(
    startDistribution(
      { mode: "connect", home, frontend: home, port: 7731, coordinator: "https://fixture.invalid" },
      { native },
    ),
    PairingError,
  );
  assert.deepEqual(readdirSync(home), []);
  assert(!state.admitted);
});

test("a chosen coordinator can use the reserved port independently of the desktop listener", async (t) => {
  state = fixture(t);
  const { home } = state.config;
  // Force the next static path check to stop before any pairing, network or listener.
  for (const coordinator of ["https://fixture.invalid:7731", "http://127.0.0.1:7731"]) {
    await assert.rejects(
      startDistribution(
        { mode: "connect", home, frontend: home, coordinator },
        { native: { startDesktopComputer, folderControl } },
      ),
      /outside the program/,
    );
  }
  assert.deepEqual(readdirSync(home), []);
});

test("a computer lost at startup cannot leave a running desktop", async (t) => {
  state = fixture(t);
  state.computer.end();
  await assert.rejects(
    startDistribution(state.config, { native: { startDesktopComputer, folderControl } }),
  );
  assert.equal(state.computerStops, 1);
  assert.equal(state.stopped, 1);
});

test("Connect confines the service to its paired root and presents only the local ticket", async (t) => {
  state = fixture(t);
  const { home, frontend } = state.config;
  const coordinator = "https://fixture.invalid";
  const keys = generateKeyPairSync("ed25519");
  const identity = keys.publicKey.export({ type: "spki", format: "der" }).toString("base64url");
  const calls: string[] = [];
  t.mock.method(globalThis, "fetch", async (url: string, options: RequestInit) => {
    assert.equal(new URL(url).origin, coordinator);
    const path = new URL(url).pathname;
    calls.push(path);
    const request = JSON.parse(String(options.body));
    switch (path) {
      case "/provider/enroll":
        assert.equal(request.role, "desktop");
        assert.equal(request.computer, true);
        return Response.json({
          identity,
          pending: "pending",
          chatgpt: { actorId: "model", credential: "fixture" },
          executor: { actorId: "worker", credential: "fixture" },
          session: "owner",
        });
      case "/provider/ready":
        return Response.json({});
      case "/provider/identity": {
        const payload = Buffer.from(JSON.stringify([coordinator, request.nonce]));
        return Response.json({
          signature: sign(null, payload, keys.privateKey).toString("base64url"),
        });
      }
      case "/provider/open":
        assert.deepEqual(request, { session: "owner", embedded: true });
        return Response.json({ code: "upstream", label: "Mac · 7B42A1" });
      case "/provider/retire":
        assert.deepEqual(request, { code: "upstream" });
        return Response.json({});
      default:
        assert.fail("Unexpected request");
    }
  });
  const app = await startDistribution(
    { mode: "connect", home, frontend, coordinator },
    {
      code: "fixture",
      native: {
        folderControl,
        startDesktopComputer: (options) => {
          assert.deepEqual(Object.keys(options).sort(), ["home", "signal"]);
          assert.equal(join(options.home, "provider", "worker"), state.provider?.dirOf("worker"));
          assert(options.home.startsWith(`${join(home, "desktop")}/`));
          return startDesktopComputer({ home, signal: options.signal });
        },
      },
    },
  );
  t.after(() => app.close());
  assert.equal(await app.open(), false);
  assert(app.embeddedTicket);
  const handoff = await app.embeddedTicket();
  assert.deepEqual(handoff, { ticket: "local", label: "Mac · 7B42A1" });
  assert.ok(Object.isFrozen(handoff));
  assert.equal(await app.folders?.request("status"), "unpaired");
  assert.equal(state.folderStarts, 0);
  state.executor.end();
  assert.deepEqual(await app.closed, { lost: true });
  assert.equal(state.computerStops, 1);
  assert.equal(state.pageStops, 1);
  assert.equal(state.stopped, 1);
  assert.equal(calls.at(-1), "/provider/retire");
});

test("local provider startup excludes person authority and unrelated identities", async (t) => {
  state = fixture(t);
  const app = await startDistribution(state.config);
  t.after(() => app.close());
  assert.equal(state.embeddedOnly, undefined);
  assert.equal(app.embeddedTicket, undefined);
  assert.equal(app.folders, undefined);
  assert.equal(state.computerStops, 0);
  const kit = state.provider;
  assert(kit);
  assert.deepEqual(Object.keys(kit).sort(), [
    "attempt",
    "closers",
    "dirOf",
    "hubUrl",
    "identity",
    "personSlot",
    "programLog",
  ]);
  assert.deepEqual(state.placement, ["dirOf"]);
  await assert.rejects(kit.personSlot("test", "actor", "test"), PairingError);
  await assert.rejects(kit.identity("management", "Other", []), PairingError);
  assert.deepEqual(state.labels, ["Model", "Desk"]);
});

test("a closed local channel during startup prevents handing the pair to placement", async (t) => {
  state = fixture(t);
  state.chatgpt.end();
  await assert.rejects(startDistribution(state.config), { name: "AbortError" });
  assert.deepEqual(state.labels, ["Model", "Desk"]);
  assert(!state.admitted);
  assert.equal(state.stopped, 1);
});

for (const reason of ["chatgpt", "executor", "quit"] as const) {
  test(`local ${reason} shutdown closes the provider kit once`, { timeout: 3000 }, async (t) => {
    state = fixture(t);
    const app = await startDistribution(state.config);
    assert(state.admitted);
    assert.deepEqual(state.labels, ["Model", "Desk"]);
    if (reason === "quit") await app.close();
    else state[reason].end();
    assert.deepEqual(await app.closed, { lost: reason !== "quit" });
    assert.equal(await app.open(), false);
    await app.close();
    assert.equal(state.stopped, 1);
  });
}
