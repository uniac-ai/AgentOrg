// Only dummy identities and local SQLite records. No application, accounts or transport.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { type Hub, HubState } from "@agentorg/hub";
import {
  agentExecution,
  capabilityProvider,
  llmSession,
  PERSON,
  providerLogin,
} from "@agentorg/interfaces";
import { describeInterface } from "@agentorg/sdk";
import { AgentData } from "../src/data.ts";
import { startLocalProvider } from "../src/local-provider.ts";

type Interrupt = "first" | "both" | "granted" | "registered" | "changed" | "withdraw";

function setup(t: test.TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "local-setup-"));
  const root = join(dir, "provider");
  mkdirSync(root, { mode: 0o700 });
  const state = HubState.open(join(dir, "hub"));
  const data = new AgentData(join(dir, "state.db"));
  t.after(() => {
    data.close();
    state.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const placement = state.createActor(PERSON, { name: "Placement" }).actorId;
  const initial = state.actors().length;
  const made = () => state.actors().length - initial;
  const hub = { state, connected: () => true, onDisconnected: () => () => {} } as unknown as Hub;
  const kit = {
    dirOf: (name: string) => join(root, name),
  };
  function prior(name: string) {
    const actor = state.createActor(PERSON, { name });
    writeFileSync(kit.dirOf(`${name}.identity`), JSON.stringify(actor), { mode: 0o600 });
    return actor.actorId;
  }
  const plan = () =>
    state.bindings(PERSON).find((b) => b.consumer === PERSON && b.export === "plan");
  const notices: string[] = [];
  state.onBindingAdded((b) => notices.push(b.export));
  let registered = 0;
  const run = (fault?: Interrupt) =>
    startLocalProvider(
      hub,
      placement,
      data,
      {
        async register(id, automatic, check) {
          assert(automatic && check);
          if (fault === "granted") throw new Error("interrupted");
          if (fault === "withdraw") {
            const b = plan();
            assert(b);
            state.unexpose(PERSON, PERSON, b.slot);
            state.expose(PERSON, { provider: b.provider, to: PERSON, export: "plan", as: b.slot });
          }
          data.register(id, true, check());
          registered++;
          if (fault === "registered") throw new Error("interrupted");
        },
        ready: async (id) => data.executors().includes(id),
      },
      kit,
      async (identity) => {
        const { actorId: chatgpt } = await identity("chatgpt", "Account", []);
        state.declareExternal(chatgpt, {
          slots: {},
          exports: {
            plan: describeInterface(providerLogin),
            session: describeInterface(llmSession),
          },
        });
        if (fault === "first") throw new Error("interrupted");
        const { actorId: executor } = await identity("executor", "Executor", [
          { slot: "model", provider: chatgpt, export: "session" },
        ]);
        state.declareExternal(executor, {
          slots: { model: describeInterface(llmSession) },
          exports: {
            execution: describeInterface(agentExecution),
            capabilities: describeInterface(capabilityProvider),
          },
        });
        if (fault === "both") throw new Error("interrupted");
        return { chatgpt, executor: fault === "changed" ? chatgpt : executor };
      },
    );
  return {
    run,
    state,
    data,
    kit,
    root,
    prior,
    placement,
    made,
    notices,
    registered: () => registered,
  };
}

for (const fault of ["first", "both", "granted", "registered"] as const) {
  test(`local setup resumes after ${fault} without repeating any grant`, async (t) => {
    const f = setup(t);
    await assert.rejects(f.run(fault), /interrupted/);
    assert.equal(f.data.localSetup()?.phase, fault === "registered" ? "complete" : "preparing");
    await f.run();
    await f.run();
    assert.equal(f.made(), 2);
    assert.equal(f.registered(), 1);
    assert.deepEqual(f.data.executors(), [f.data.localSetup()?.executor]);
    assert.deepEqual([...f.notices].sort(), ["capabilities", "execution", "plan", "session"]);
  });
}

for (const fault of [
  "before staging",
  "before flush",
  "after flush",
  "after issuance",
  "after rename",
] as const) {
  test(`an interruption ${fault} never adopts an unissued key or replaces an issued actor`, async (t) => {
    const f = setup(t);
    const issue = f.state.createStagedActor.bind(f.state);
    const stage = f.data.stageLocal.bind(f.data);
    const interrupt = () => {
      throw new Error("interrupted");
    };
    const issuance = t.mock.method(
      f.state,
      "createStagedActor",
      (...args: Parameters<typeof issue>) => {
        const made = issue(args[0], args[1], (actor) => {
          if (fault === "before staging") interrupt();
          args[2](actor);
          if (fault === "after flush") interrupt();
        });
        if (fault === "after issuance") interrupt();
        return made;
      },
    );
    const staging = t.mock.method(f.data, "stageLocal", (...args: Parameters<typeof stage>) => {
      if (fault === "after rename" && args[0].chatgpt) interrupt();
      stage(...args);
      if (fault === "before flush" && args[0].pending) interrupt();
    });
    await assert.rejects(f.run(), /interrupted/);
    issuance.mock.restore();
    staging.mock.restore();
    const issued = fault === "after issuance" || fault === "after rename";
    const pending = f.data.localSetup()?.pending;
    assert.equal(!!pending, fault !== "before staging");
    assert.equal(f.made(), Number(issued));
    assert.equal(readdirSync(f.root).length, Number(issued || fault === "after flush"));
    assert.deepEqual(f.notices, []);
    await f.run();
    assert.equal(f.data.localSetup()?.chatgpt === pending, issued);
    assert.deepEqual(readdirSync(f.root).sort(), ["chatgpt.identity", "executor.identity"]);
    assert.equal(f.made(), 2);
    assert.equal(f.registered(), 1);
  });
}

for (const fault of ["absent", "swapped", "closed"] as const) {
  test(`an issued pending identity stays denied when ${fault}`, async (t) => {
    const f = setup(t);
    const issue = f.state.createStagedActor.bind(f.state);
    const issuance = t.mock.method(
      f.state,
      "createStagedActor",
      (...args: Parameters<typeof issue>) => {
        issue(...args);
        throw new Error("interrupted");
      },
    );
    await assert.rejects(f.run(), /interrupted/);
    issuance.mock.restore();
    const pending = f.data.localSetup()?.pending;
    const [file] = readdirSync(f.root);
    assert(pending && file);
    if (fault === "absent") rmSync(f.kit.dirOf(file));
    if (fault === "swapped") {
      const other = f.state.createActor(PERSON, { name: "Other" });
      writeFileSync(f.kit.dirOf(file), JSON.stringify(other));
    }
    if (fault === "closed") f.state.closeActor(PERSON, pending);
    const before = f.made();
    await assert.rejects(f.run());
    assert.equal(f.made(), before);
    assert.deepEqual(f.notices, []);
    assert.deepEqual(f.data.executors(), []);
  });
}

for (const early of ["plan", "execution"] as const) {
  test(`withdrawal of an earlier ${early} consumes that role's first-use right`, async (t) => {
    const f = setup(t);
    await assert.rejects(f.run(early === "plan" ? "first" : "both"), /interrupted/);
    const row = f.data.localSetup();
    const provider = early === "plan" ? row?.chatgpt : row?.executor;
    const to = early === "plan" ? PERSON : f.placement;
    assert(provider);
    if (early === "plan") assert.equal(row?.executor, null);
    const { slot } = f.state.expose(PERSON, { provider, to, export: early });
    f.state.unexpose(PERSON, to, slot);
    await assert.rejects(f.run());
    await assert.rejects(f.run());
    assert.deepEqual(f.notices, [early]);
    assert.deepEqual(f.data.executors(), []);
    assert.equal(f.state.binding(to, slot), undefined);
  });
}

test("a failed Hub commit rolls back all grants and permits exactly one fresh retry", async (t) => {
  const f = setup(t);
  const db = new DatabaseSync(join(f.state.home, "hub.db"));
  try {
    db.exec(`CREATE TABLE fail_commit (id TEXT REFERENCES actors(id) DEFERRABLE INITIALLY DEFERRED);
      CREATE TRIGGER reject_plan AFTER INSERT ON bindings WHEN NEW.export = 'plan'
      BEGIN INSERT INTO fail_commit VALUES ('missing'); END;`);
    await assert.rejects(f.run(), /FOREIGN KEY constraint failed/);
    db.exec("DROP TRIGGER reject_plan");
  } finally {
    db.close();
  }
  const row = f.data.localSetup();
  assert(row?.executor && row.chatgpt);
  assert.equal(f.state.bindings(row.executor).length, 0);
  assert.equal(f.state.bindings(row.chatgpt).length, 0);
  assert.deepEqual(f.notices, []);
  assert.deepEqual(f.data.executors(), []);
  await f.run();
  await f.run();
  assert.equal(f.made(), 2);
  assert.equal(f.registered(), 1);
  assert.deepEqual(f.data.executors(), [row.executor]);
  assert.deepEqual([...f.notices].sort(), ["capabilities", "execution", "plan", "session"]);
});

for (const fault of ["granted", "registered"] as const) {
  for (const role of ["plan", "execution", "capabilities"] as const) {
    test(`${role} withdrawal after ${fault} stays withdrawn`, async (t) => {
      const f = setup(t);
      await assert.rejects(f.run(fault), /interrupted/);
      const to = role === "plan" ? PERSON : f.placement;
      const grant = f.state.bindings(to).find((b) => b.consumer === to && b.export === role);
      assert(grant);
      f.state.unexpose(PERSON, to, grant.slot);
      if (fault === "registered") await f.run();
      else await assert.rejects(f.run());
      assert.equal(f.state.binding(to, grant.slot), undefined);
      assert.equal(f.notices.length, 4);
      assert.equal(f.registered(), fault === "registered" ? 1 : 0);
    });
  }
}

test("a registered local executor detached before the reply is never registered again", async (t) => {
  const f = setup(t);
  await assert.rejects(f.run("registered"), /interrupted/);
  const [executor] = f.data.executors();
  assert(executor);
  f.data.register(executor, false);
  await f.run();
  assert.equal(f.registered(), 1);
  assert.deepEqual(f.data.executors(), []);
});

test("an initial plan replaced during discovery cannot settle the original attempt", async (t) => {
  const f = setup(t);
  await assert.rejects(f.run("withdraw"));
  assert.deepEqual(f.data.executors(), []);
  assert.equal(f.data.localSetup()?.phase, "preparing");
  const before = f.notices.slice();
  await f.run();
  assert.equal(f.registered(), 1);
  assert.deepEqual(f.notices, before);
});

test("a terminal receipt cannot be written for another account", async (t) => {
  const f = setup(t);
  await assert.rejects(f.run("granted"), /interrupted/);
  const executor = f.data.localSetup()?.executor;
  assert(executor);
  assert.throws(() => f.data.register(executor, true, "other"));
  assert.equal(f.data.localSetup()?.phase, "preparing");
  assert.deepEqual(f.data.executors(), []);
});

test("a prior pair can return without setup or grants", async (t) => {
  const f = setup(t);
  f.prior("chatgpt");
  f.prior("executor");
  await f.run();
  assert.equal(f.made(), 2);
  assert.equal(f.registered(), 0);
  assert.deepEqual(f.notices, []);
});

test("a previous account cannot initialize a freshly issued executor", async (t) => {
  const f = setup(t);
  const chatgpt = f.prior("chatgpt");
  assert.equal(f.data.localSetup(), undefined);
  f.data.stageLocal({ chatgpt, executor: null, pending: null, phase: "preparing" });
  await assert.rejects(f.run());
  assert.equal(f.made(), 2);
  assert.deepEqual(f.notices, []);
  assert.deepEqual(f.data.executors(), []);
});

for (const fault of ["prior", "partial", "unknown", "closed", "replaced", "changed"] as const) {
  test(`local setup refuses ${fault} state before granting`, async (t) => {
    const f = setup(t);
    if (fault === "prior") mkdirSync(f.kit.dirOf("chatgpt"));
    if (fault === "partial") f.prior("chatgpt");
    if (fault === "unknown") writeFileSync(f.kit.dirOf("unexpected"), "");
    if (fault === "closed" || fault === "replaced") {
      await assert.rejects(f.run("both"), /interrupted/);
      const first = f.data.localSetup()?.chatgpt;
      assert(first);
      if (fault === "closed") f.state.closeActor(PERSON, first);
      else renameSync(f.kit.dirOf("executor.identity"), f.kit.dirOf("chatgpt.identity"));
    }
    await assert.rejects(f.run(fault === "changed" ? fault : undefined));
    assert.deepEqual(f.notices, []);
    assert.deepEqual(f.data.executors(), []);
  });
}
