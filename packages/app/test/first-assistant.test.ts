import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { runFirstAssistant } from "../src/first-assistant.ts";

const waiting = { made: true, agent: "one", computer: "waiting" };
const choice = { executor: "bundled", revision: "current" };
const offer = { provider: "placement", id: "assistant", choice };

function setup(t: test.TestContext, saved = false) {
  const root = mkdtempSync(join(tmpdir(), "first-assistant-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const file = join(root, "assistant.json");
  if (saved) writeFileSync(file, JSON.stringify(waiting));
  const progress = () => {
    if (!existsSync(file)) return;
    const { at: _, ...record } = JSON.parse(readFileSync(file, "utf8"));
    return record;
  };
  const granted = { executor: true, computer: true };
  const stop = new AbortController();
  const steps: string[] = [];
  const creation: { method: string; input: unknown }[] = [];
  const replies: Record<string, () => unknown> = {
    catalog: () => ({
      bases: [{ ...offer, choice: { ...choice, executor: "other" } }, offer],
    }),
    list: () => ({ agents: saved ? [{ agent: "one" }] : [] }),
    get: () => ({ units: [] }),
    units: () => ({ units: [] }),
    check: () => ({ problems: [] }),
    create: () => ({ agent: "one" }),
    addUnit: () => ({}),
  };
  const options: Parameters<typeof runFirstAssistant>[0] = {
    agents: "placement",
    executor: "bundled",
    computer: "computer",
    management: "management",
    macRecord: null,
    dirOf: (name) => join(root, name),
    log() {},
    signal: stop.signal,
    executorReady: async () => granted.executor,
    computerReady: () => granted.computer,
    provider: {
      async macService() {
        steps.push("wait");
        return true;
      },
      async switchOn() {
        steps.push("switch");
        return [];
      },
    },
    async call<T>(slot: string, method: string, input: unknown = {}) {
      if (slot === "creation") creation.push({ method, input });
      else assert.equal(slot, "agents");
      const reply = replies[method];
      assert(reply);
      steps.push(method);
      return reply() as T;
    },
  };
  return {
    options,
    granted,
    steps,
    stop,
    progress,
    replies,
    creation,
    run: () => runFirstAssistant(options),
  };
}

test("a missing executor grant skips even the first service wait", async (t) => {
  const s = setup(t);
  s.granted.executor = false;
  await s.run();
  assert.deepEqual(s.steps, []);
  assert.equal(s.progress(), undefined);
});

for (const role of ["executor", "computer"] as const) {
  for (const saved of [false, true]) {
    test(`losing the ${role} grant during a service wait stops ${saved ? "addition" : "creation"}`, async (t) => {
      const s = setup(t, saved);
      let answer!: (ready: boolean) => void;
      const waitingForService = new Promise<void>((entered) => {
        s.options.provider.macService = () =>
          new Promise((resolve) => {
            answer = resolve;
            entered();
          });
      });
      const running = s.run();
      await waitingForService;
      s.granted[role] = false;
      answer(true);
      await running;
      assert.deepEqual(s.steps, saved ? [] : ["list"]);
      assert.deepEqual(s.progress(), saved ? waiting : undefined);
    });
  }
}

test("shutdown stops waiting for read-only discovery", async (t) => {
  const s = setup(t);
  s.options.executorReady = () => new Promise(() => {});
  const running = s.run();
  assert.equal(getEventListeners(s.stop.signal, "abort").length, 1);
  s.stop.abort();
  await running;
  assert.equal(getEventListeners(s.stop.signal, "abort").length, 0);
  assert.deepEqual(s.steps, []);
});

test("a late check cannot authorize creation after withdrawal", async (t) => {
  const s = setup(t);
  s.replies.check = () => {
    s.granted.executor = false;
    return { problems: [] };
  };
  await s.run();
  assert.deepEqual(s.steps, ["list", "wait", "catalog", "list", "switch", "units", "check"]);
  assert.deepEqual(s.progress(), { switched: true });
});

for (const answered of [true, false]) {
  test(`the default CLI pins its own executor when creating ${answered ? "with" : "without"} a computer`, async (t) => {
    const s = setup(t);
    s.options.provider.macService = async () => answered;
    await s.run();
    const stack = {
      base: { provider: "placement", creatable: "assistant" },
      template: "assistant",
    };
    const created = s.creation.at(-1);
    assert.equal(created?.method, "create");
    const input = created?.input as { request: { stack: { units: unknown[] } } };
    const request = { stack: { ...stack, units: input.request.stack.units }, name: "Assistant" };
    assert.deepEqual(s.creation, [
      { method: "catalog", input: {} },
      ...(answered ? [{ method: "check", input: { choice, stack: request.stack } }] : []),
      { method: "create", input: { choice, request } },
    ]);
  });
}

test("an absent bundled offer cannot be replaced with another executor or runtime", async (t) => {
  const s = setup(t);
  s.replies.catalog = () => ({
    bases: [
      { ...offer, choice: { ...choice, executor: "other" } },
      { ...offer, id: "other" },
      { ...offer, provider: "other" },
    ],
  });
  await s.run();
  assert.deepEqual(s.steps, ["list", "wait", "catalog"]);
  assert.equal(s.progress(), undefined);
});

test("shutdown during the unit lookup prevents a late addition", async (t) => {
  const s = setup(t, true);
  s.replies.units = () => {
    s.stop.abort();
    return { units: [] };
  };
  await s.run();
  assert.deepEqual(s.steps, ["wait", "list", "get", "switch", "units"]);
  assert.deepEqual(s.progress(), { ...waiting, switched: true });
});

for (const saved of [false, true]) {
  test(`a healthy start ${saved ? "adds the pending computer" : "creates once"} and records completion`, async (t) => {
    const s = setup(t, saved);
    await s.run();
    const effects = s.steps.filter((step) => ["switch", "create", "addUnit"].includes(step));
    assert.deepEqual(effects, ["switch", saved ? "addUnit" : "create"]);
    assert.deepEqual(s.progress(), {
      switched: true,
      made: true,
      agent: "one",
      ...(saved ? { computer: "added" } : {}),
    });
    assert.equal(getEventListeners(s.stop.signal, "abort").length, 0);
    s.steps.length = 0;
    await s.run();
    assert.deepEqual(s.steps, []);
  });
}

test("computer withdrawal while executor discovery settles stops the first setup", async (t) => {
  const s = setup(t);
  s.options.executorReady = async () => {
    s.granted.computer = false;
    return true;
  };
  await s.run();
  assert.deepEqual(s.steps, []);
  assert.equal(s.progress(), undefined);
});

test("a retry after a refusal still needs the grant", async (t) => {
  const s = setup(t);
  let waits = 0;
  s.options.provider.macService = async () => {
    if (++waits > 1) s.stop.abort();
    return true;
  };
  s.replies.check = () => ({ problems: [{ unit: 0, message: "Unavailable" }] });
  s.options.log = () => {
    s.granted.executor = false;
  };
  await s.run();
  assert.equal(waits, 1);
  assert.equal(getEventListeners(s.stop.signal, "abort").length, 0);
  assert.equal(s.granted.executor, false);
  assert.deepEqual(s.progress(), { switched: true });
});

test("a creation in progress at shutdown still records its result", async (t) => {
  const s = setup(t);
  s.replies.create = () => {
    s.stop.abort();
    return { agent: "one" };
  };
  await s.run();
  assert.deepEqual(s.progress(), { switched: true, made: true, agent: "one" });
});

for (const during of ["service", "switch", "units", "check"]) {
  test(`an owner creating an agent during ${during} prevents the first Assistant`, async (t) => {
    const s = setup(t);
    const create = () => {
      s.replies.list = () => ({ agents: [{ agent: "other" }] });
    };
    if (during === "service") {
      s.options.provider.macService = async () => {
        create();
        return false;
      };
    } else if (during === "switch") {
      s.options.provider.switchOn = async () => {
        create();
        return [];
      };
    } else {
      s.replies[during] = () => {
        create();
        return during === "check" ? { problems: [] } : { units: [] };
      };
    }
    await s.run();
    assert.deepEqual(
      s.steps.filter((step) => step === "create"),
      [],
    );
    assert.deepEqual(
      s.progress(),
      during === "service" ? { made: false } : { switched: true, made: false },
    );
  });
}

for (const change of ["unit", "capability", "removal"]) {
  test(`an owner's ${change} during pending setup prevents a second computer`, async (t) => {
    const s = setup(t, true);
    if (change === "unit") {
      s.options.provider.switchOn = async () => {
        s.replies.get = () => ({ units: [{ unit: "computer" }] });
        return [];
      };
    } else {
      s.replies.units = () => {
        if (change === "removal") s.replies.list = () => ({ agents: [] });
        else s.replies.get = () => ({ units: [], capabilities: [{ id: "computer" }] });
        return { units: [] };
      };
    }
    await s.run();
    assert.deepEqual(
      s.steps.filter((step) => step === "addUnit"),
      [],
    );
    assert.deepEqual(s.progress(), { ...waiting, switched: true, computer: "not added" });
  });
}
