// Exercise the actual management gate, planner and rollback with inert Hub and maker calls.
import assert from "node:assert/strict";
import test from "node:test";
import { PERSON } from "@agentorg/interfaces";
import { type BaseOffer, type Choice, createAgentEnd } from "../src/agent.ts";
import { createAnswers } from "../src/answers.ts";
import { createBuild, type PlacementAuthority } from "../src/build.ts";

const owner = { caller: PERSON };
const stack = { base: { provider: "maker", creatable: "toy" }, units: [] };
const request = { name: "Scout", stack };
const first = { executor: "a", revision: "one" };
const second = { executor: "b", revision: "two" };
// @ts-expect-error Work must be saved before the Hub transaction can commit.
const _asyncWork: Parameters<PlacementAuthority["withWork"]>[2] = async () => undefined;

function setup(authority?: PlacementAuthority, saving?: () => void) {
  const rows: BaseOffer[] = [first, second].map((choice) => ({
    id: "toy",
    title: "Toy",
    description: "",
    asks: [],
    instructions: choice.executor,
    choice,
  }));
  const actors = new Map([
    ["maker", { name: "Coordinator" }],
    ["a", { name: "Pine" }],
    ["b", { name: "Pine" }],
  ]);
  const agents: Record<
    string,
    { provider: string; instructions: string; capabilities: { id: string }[] }
  > = {};
  const creating = new Map();
  const events: string[] = [];
  const allocations: { choice: Choice; plugins: string[]; provision?: string }[] = [];
  const activity: { tool: string; outcome: string }[] = [];
  const provider = {
    actor: "maker",
    call: {
      creatable: async () => ({ creatables: rows }),
      status: async () => ({ state: "stopped" as const }),
      async allocate(input: (typeof allocations)[number]) {
        allocations.push(input);
        return { agent: "made", chat: "chat", assignment: "original" };
      },
      async mounted() {
        if (authority) assert.fail("mounted during preparation");
      },
      async confirm(input: { agent: string; choice: Choice; assignment: string }) {
        events.push("confirm");
        assert.deepEqual(input, {
          agent: "made",
          choice: allocations.at(-1)?.choice,
          assignment: "original",
        });
        if (!rows.some((row) => row.choice === input.choice)) throw new Error("Withdrawn");
      },
      async retire() {
        events.push("retire");
      },
    },
  };
  const hub = {
    openActors: async () => actors,
    nameOf: async (actor: string) => actors.get(actor)?.name ?? actor,
    reachSkillsOf: async () => {},
    reachPerson: async () => "held",
    expose: async () => {},
    exposeConnection: async () => {},
    unexpose: async () => {},
    closing: async (_agent: string, remove: () => Promise<void>) => remove(),
  };
  const common = {
    hub,
    self: "manager",
    records: { agents, connections: {}, templates: {} },
    creating,
    capabilityEnd: { unitsOffered: async () => [] },
    library: { list: () => [], has: () => true },
    log: { error: assert.fail, warn() {} },
    save() {
      events.push("save");
      saving?.();
    },
  };
  const agentEnd = {
    ...createAgentEnd({ ...common, exposed: () => [provider] } as never),
    listOf: () => [],
    async give() {
      if (authority) events.push("give");
    },
  };
  const template = {
    id: "basic",
    title: "Basic",
    base: { provider: "Coordinator", creatable: "toy" },
    units: [],
  };
  const build = createBuild({ ...common, agentEnd, shipped: [template], authority } as never);
  const answers = createAnswers({
    ...common,
    agentEnd,
    hubEnd: hub,
    build,
    fromEach: async (list: unknown[], read: (item: unknown) => Promise<unknown>) =>
      Promise.all(list.map(read)),
    activity: { add: (entry: (typeof activity)[number]) => activity.push(entry) },
  } as never);
  return {
    ...answers,
    build,
    provider,
    agentsKept: agents,
    creating,
    activity,
    events,
    allocations,
    rows,
    hub,
    template,
  };
}

function managed(activate = () => {}, saving?: () => void) {
  let offered: BaseOffer | undefined;
  const work = { beforeSave() {}, afterSave() {} };
  const f = setup(
    {
      provider: "maker",
      reconcile: () => assert.fail("No startup during creation"),
      reachWork: () => assert.fail("No maker during creation"),
      offer: () => offered,
      withWork(_agent, choice, apply) {
        work.beforeSave();
        if (offered?.choice !== choice) throw new Error("Offer changed.");
        apply(["actual_capability", "actual_tools"]);
        work.afterSave();
      },
      begin(caller, choice) {
        assert.equal(caller, PERSON);
        assert.deepEqual(choice, second);
        f.events.push("begin");
        return {
          provision: "attempt",
          cancel() {
            f.events.push("cancel");
          },
          commit(agent, assignment, save) {
            assert.deepEqual([agent, assignment], ["made", "original"]);
            save();
            activate();
            f.events.push("activate");
          },
        };
      },
    },
    saving,
  );
  f.hub.expose = async () => assert.fail("chat during preparation");
  f.hub.reachPerson = async () => assert.fail("managed Work cannot use the public grant path");
  const create = async () => f.creation.create({ choice: second, request }, owner);
  return {
    ...f,
    create,
    work,
    offer: (row?: BaseOffer) => {
      offered = row;
    },
  };
}

test("Team lists only managed agents with open actors, including a stopped agent", async () => {
  const f = managed();
  const actors = await f.hub.openActors();
  actors.set("computer", { name: "Computer" });
  actors.set("made", { name: "Scout" });
  const list = async () => (await f.agents.list({}, owner)).agents;
  assert.deepEqual(await list(), []);
  assert.deepEqual(f.allocations, []);
  await f.create();
  const saved = structuredClone(f.agentsKept);
  const rows = await list();
  assert.deepEqual(
    rows.map(({ agent, status }) => [agent, status.state]),
    [["made", "stopped"]],
  );
  assert.equal((await f.agents2.list({}, owner)).agents.length, 1);
  actors.delete("made");
  assert.deepEqual(await list(), []);
  assert.deepEqual(f.agentsKept, saved);
  assert.equal(f.allocations.length, 1);
});

test("an activation failure compensates the saved row without giving a first tree", async () => {
  const f = managed(() => {
    throw new Error("activation failed");
  });
  await assert.rejects(f.create, /activation failed/);
  assert.deepEqual(f.events, ["begin", "confirm", "save", "save", "cancel"]);
  assert.deepEqual(f.agentsKept, {});
  assert.equal(f.creating.size, 0);
});

test("a lost allocation reply cancels the operation registered before dispatch", async () => {
  const f = managed();
  f.provider.call.allocate = async (input) => {
    assert.equal(input.provision, "attempt");
    throw new Error("reply lost");
  };
  await assert.rejects(f.create, /reply lost/);
  assert.deepEqual(f.events, ["begin", "cancel"]);
  assert.deepEqual(f.agentsKept, {});
});

test("managed Work waits for commit and retries an unavailable exposure only once", async () => {
  const f = managed();
  const selected = f.rows[1];
  assert(selected);
  selected.capability = { id: "work", title: "Activity", views: [] };
  f.offer(selected);
  let tries = 0;
  f.work.beforeSave = () => {
    f.events.push("work");
    if (++tries === 1) throw new Error("away");
  };
  await f.create();
  assert.deepEqual(f.events, ["begin", "confirm", "save", "activate", "work", "give"]);
  assert.equal(f.agentsKept.made?.capabilities.length, 0);
  await Promise.all([f.build.holdOwns("made"), f.build.holdOwns("made")]);
  assert.equal(tries, 2);
  assert.deepEqual(
    f.agentsKept.made?.capabilities.map((one) => one.id),
    ["work"],
  );
});

test("management saves before activation and defers capability backfill without the assigned offer", async () => {
  const f = managed();
  await f.create();
  assert.deepEqual(f.events, ["begin", "confirm", "save", "activate", "give"]);
  const [a, b] = f.rows;
  assert(a && b);
  a.capability = { id: "sibling", title: "A only", views: [] };
  await f.build.holdOwns("made");
  assert.equal(f.agentsKept.made?.capabilities.length, 0);
  const own = { ...b, capability: { id: "own", title: "B only", views: [] } };
  f.offer(own);
  f.work.beforeSave = () => f.offer();
  await f.build.holdOwns("made");
  assert.equal(f.agentsKept.made?.capabilities.length, 0);
  f.work.beforeSave = () => {};
  f.offer(own);
  await f.build.holdOwns("made");
  assert.deepEqual(
    f.agentsKept.made?.capabilities.map((c) => c.id),
    ["own"],
  );
});

test("a failed Work save keeps the committed agent and retries the exact returned slots", async () => {
  let saves = 0;
  const f = managed(undefined, () => {
    if (++saves === 2) throw new Error("Could not save Work.");
  });
  const selected = f.rows[1];
  assert(selected);
  selected.capability = {
    id: "work",
    title: "Activity",
    views: [{ id: "activity", place: "column", kind: "activity", operation: "work", slot: "work" }],
  };
  f.offer(selected);
  await f.create();
  assert.equal(saves, 2);
  assert.equal(f.agentsKept.made?.capabilities.length, 0);
  await f.build.holdOwns("made");
  const caps = f.agentsKept.made?.capabilities;
  assert(caps && caps.length === 1);
  assert.deepEqual((caps[0] as { person?: unknown }).person, {
    capability: "actual_capability",
    operations: { work: "actual_tools" },
  });
});

test("a failed Work grant commit compensates only its own saved capability", async () => {
  const f = managed();
  const selected = f.rows[1];
  assert(selected);
  selected.capability = { id: "work", title: "Activity", views: [] };
  f.offer(selected);
  f.work.afterSave = () => {
    throw new Error("Commit denied.");
  };
  await f.create();
  assert.deepEqual(f.events, ["begin", "confirm", "save", "activate", "save", "save", "give"]);
  assert.equal(f.agentsKept.made?.capabilities.length, 0);
  f.work.afterSave = () => {};
  await f.build.holdOwns("made");
  assert.deepEqual(
    f.agentsKept.made?.capabilities.map((one) => one.id),
    ["work"],
  );
});

test("only the person sees both actual offers, while published lists keep one unpinned default", async () => {
  const f = setup();
  const legacy = await f.agents.creatable({}, owner);
  assert.equal(legacy.creatables.length, 1);
  assert.equal(legacy.creatables[0]?.instructions, "a");
  assert(!("choice" in (legacy.creatables[0] ?? {})));
  assert.equal((await f.agents.units({}, owner)).bases.length, 1);
  const { bases } = await f.creation.catalog({}, owner);
  assert.deepEqual(
    bases.map(({ provider, executorName, instructions, choice }) => [
      provider,
      executorName,
      instructions,
      choice,
    ]),
    [
      ["maker", "Pine", "a", first],
      ["maker", "Pine", "b", second],
    ],
  );
  const other = { caller: "another-program" };
  await assert.rejects(async () => f.creation.catalog({}, other), { code: "forbidden" });
  await assert.rejects(async () => f.creation.check({ choice: second, stack }, other), {
    code: "forbidden",
  });
  await assert.rejects(async () => f.creation.create({ choice: second, request }, other), {
    code: "forbidden",
  });
  assert.deepEqual(f.allocations, []);
});

test("checking and creating use the selected definition, including portable templates", async () => {
  const f = setup();
  f.rows[1]?.asks.push({ id: "job", title: "Job" });
  assert.equal((await f.creation.check({ choice: first, stack }, owner)).problems.length, 0);
  assert.equal((await f.creation.check({ choice: second, stack }, owner)).problems.length, 1);
  const original = structuredClone(f.template);
  await f.creation.create(
    {
      choice: second,
      request: {
        name: "Scout",
        template: "basic",
        answers: { job: "test" },
      },
    },
    owner,
  );
  assert.deepEqual(f.template, original);
  assert.deepEqual(f.allocations[0]?.choice, second);
  assert.equal(f.agentsKept.made?.instructions, "b");
  assert.equal(f.agentsKept.made?.provider, "maker");
  assert(!("choice" in (f.agentsKept.made ?? {})));
  assert.deepEqual(f.events, ["confirm", "save"]);
  assert.equal(f.activity[0]?.tool, "create_basic");
});

test("a stale provider cannot reach allocation or fall back to a sibling", async () => {
  const f = setup();
  f.rows.pop();
  assert.equal((await f.creation.check({ choice: second, stack }, owner)).problems.length, 1);
  await assert.rejects(async () => f.creation.create({ choice: second, request }, owner), {
    code: "unavailable",
  });
  assert.deepEqual(f.allocations, []);
  assert.equal(f.activity[0]?.outcome, "refused");
});

test("withdrawal during setup unwinds the provisional agent before any save", async () => {
  const f = setup();
  f.hub.expose = async () => {
    f.rows.pop();
  };
  const memory = { provider: "manager", unit: "memory" };
  const control = { provider: "manager", unit: "control", values: { templates: ["basic"] } };
  await assert.rejects(
    async () =>
      f.creation.create(
        {
          choice: second,
          request: { ...request, stack: { ...stack, units: [memory, control] } },
        },
        owner,
      ),
    /Withdrawn/,
  );
  assert.deepEqual(f.allocations[0]?.plugins, ["memory", "control"]);
  assert.deepEqual(f.events, ["confirm", "retire"]);
  assert.equal(f.creating.size, 0);
  assert.deepEqual(f.agentsKept, {});
});

for (const version of ["agents", "agents2"] as const) {
  test(`${version} defaults once, confirms and refuses an empty catalog`, async () => {
    const f = setup();
    const create = async () =>
      version === "agents"
        ? f.agents.create(request, owner)
        : f.agents2.create({ name: request.name }, owner);
    await create();
    assert.deepEqual(f.allocations[0]?.choice, first);
    assert.deepEqual(f.events, ["confirm", "save"]);
    f.rows.length = 0;
    await assert.rejects(create);
    assert.equal(f.allocations.length, 1);
  });
}
