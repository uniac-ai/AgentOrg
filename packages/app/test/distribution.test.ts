// Resolve only the three lazy local startup imports to these inert stand-ins.
import assert from "node:assert/strict";
import { readdirSync } from "node:fs";
import { registerHooks } from "node:module";
import { join } from "node:path";
import test from "node:test";
import type { AgentsKit } from "@agentorg/agent-provider";
import { PairingError, startDistribution } from "../src/distribution.ts";
import { folders } from "./distribution-folders.ts";

function channel() {
  let end!: () => void;
  const closed = new Promise<void>((resolve) => {
    end = resolve;
  });
  return { closed, end };
}

function fixture(t: test.TestContext) {
  const { home, frontend } = folders(t);
  const imports = [
    "@agentorg/coordinator",
    "@agentorg/agent-provider",
    "@agentorg/person-cli/browser",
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
export async function startCoordinator({ startProvider }: { startProvider: Provider }) {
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
  return { closed: host.closed.then(() => ({ lost: false })), close };
}

test("local provider startup excludes person authority and unrelated identities", async (t) => {
  state = fixture(t);
  const app = await startDistribution(state.config);
  t.after(() => app.close());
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
