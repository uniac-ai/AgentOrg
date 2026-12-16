// Only built-in, deterministic fakes. Use management's real queue for competing agents.
import assert from "node:assert/strict";
import test from "node:test";
import { PERSON } from "@agentorg/interfaces";
import { Refused } from "@agentorg/sdk";
import { createAnswers } from "../src/answers.ts";
import { createBuild } from "../src/build.ts";
import { type ComputerAuthority, computerAccess } from "../src/computers.ts";
import type { FolderSetup } from "../src/folders.ts";
import { createMounts } from "../src/mounts.ts";
import { Records } from "../src/records.ts";

const who = { caller: "device" };
const denied = { code: "forbidden" };
function barrier() {
  let open!: () => void;
  const wait = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { open, wait };
}

function setup() {
  const agent = { provider: "maker", creatable: "test", instructions: "", skills: [] };
  const records = Records.parse({ agents: { a: agent, b: agent }, connections: {} });
  const { serial } = createBuild({ records, agentEnd: {} } as never);
  const roots = new Map([
    ["device", "device"],
    ["sibling", "second"],
  ]);
  const closed = new Set<string>();
  const observers = new Set<() => void>();
  const grants: string[] = [];
  const issued = new Map<string, string>();
  const assignments = new Map(["a", "b"].map((id) => [id, new AbortController()]));
  let mac = new AbortController();
  let read!: (id: string) => FolderSetup;
  const scope: ComputerAuthority = {
    root: (id) => roots.get(id),
    assignment: (id) => assignments.get(id)?.signal,
    providers: () => [{ root: "device", name: "Mac", signal: mac.signal }],
    setup: (fn) => {
      read = fn;
    },
    ready: (id) => id === "device",
    actor: (actorId) => ({
      actorId,
      name: actorId,
      state: "created",
      package: "external",
      connected: true,
    }),
    create(root) {
      const actorId = `child_${roots.size}`;
      roots.set(actorId, root);
      return { actorId, credential: "" };
    },
    close(_root, id) {
      closed.add(id);
    },
    grant(id, to, _slot, save) {
      grants.push(`${id}/${to}`);
      save();
      issued.set(id, to);
    },
    async release(_root, id, agent, remove) {
      if (!issued.has(id)) return;
      assert.equal(issued.get(id), agent);
      closed.add(id);
      await remove();
      issued.delete(id);
    },
    compatible: (id) => !closed.has(id),
    held: (_root, id, agent) => grants.includes(`${id}/${agent}`) && !closed.has(id),
    observe(_root, retire) {
      observers.add(retire);
      return () => observers.delete(retire);
    },
  };
  const access = computerAccess(scope, records);
  const make = async () => (await access.actors.create({ name: "Files" }, who)).actorId;
  const remove = async (actorId: string) => access.actors.close({ actorId }, who);
  const offer = (id: string) => {
    const [row] = read(id).folders;
    assert(row);
    return row.provider;
  };
  const run = (
    id: string,
    work: (issued: string) => Promise<string>,
    ref = offer(id),
    caller: string = PERSON,
    save = () => {},
  ) =>
    access.run(ref, id, caller, serial, async () => {
      const request = access.begin(who.caller, id);
      assert(request);
      await access.actors.get({ actorId: id }, who);
      const child = await make();
      const connection = await work(child);
      request.accept({
        instance: id,
        connections: [{ connection, slot: "work_folder", target: "Agent work folder" }],
        results: [],
      });
      request.commit(save);
      return child;
    });
  return {
    access,
    observers,
    scope,
    make,
    run,
    remove,
    grants,
    closed,
    offer,
    read,
    records,
    assignments,
    replace: () => {
      mac.abort();
      issued.clear();
      mac = new AbortController();
    },
  };
}

test("only the current target and unbound, owned children are available to a computer", async () => {
  const { access, run, make, remove, closed } = setup();
  const lookup = async (actorId: string) => access.actors.get({ actorId }, who);
  await assert.rejects(async () => access.actors.list({}, who), denied);
  await assert.rejects(make, denied);
  await assert.rejects(lookup("a"), denied);
  const id = await run("a", async (child) => {
    assert.equal((await lookup("a")).actorId, "a");
    await assert.rejects(lookup("b"), denied);
    await assert.rejects(
      async () => access.actors.create({ name: "X", bindings: [] }, who),
      denied,
    );
    await assert.rejects(remove("sibling"), denied);
    return child;
  });
  await assert.rejects(remove(id), denied);
  assert.throws(() => access.exclude(id), denied);
  await access.remove("device", "a", id, async () => {});
  assert.deepEqual([...closed], [id]);
});

for (const revoked of [false, true]) {
  test(`simultaneous computer requests ${revoked ? "stop at withdrawal" : "complete in order"}`, async () => {
    const { run, observers, grants, closed } = setup();
    const entered = barrier();
    const release = barrier();
    const order: string[] = [];
    const a = run("a", async (child) => {
      order.push("a");
      entered.open();
      await release.wait;
      return child;
    });
    await entered.wait;
    const b = run("b", async (child) => {
      order.push("b");
      return child;
    });
    assert.deepEqual(order, ["a"]);
    assert.equal(observers.size, 2);
    if (revoked) for (const retire of observers) retire();
    release.open();
    if (revoked) {
      await Promise.all([assert.rejects(a, denied), assert.rejects(b, denied)]);
      assert.deepEqual(order, ["a"]);
      assert.equal(closed.size, 1);
      assert.deepEqual(grants, []);
    } else {
      const [first, next] = await Promise.all([a, b]);
      assert.notEqual(first, next);
      assert.deepEqual(order, ["a", "b"]);
      assert.deepEqual(grants, [`${first}/a`, `${next}/b`]);
      assert.equal(closed.size, 0);
    }
    assert.equal(observers.size, 0);
  });
}

test("crossed and incompatible replies retire only the new issuance", async () => {
  const { run, remove, scope, grants, closed } = setup();
  const first = await run("a", async (child) => child);
  const issued: string[] = [];
  for (const stale of [first, "sibling", "device", "b"]) {
    await assert.rejects(
      run("b", async (child) => {
        issued.push(child);
        await assert.rejects(remove(first), denied);
        return stale;
      }),
      denied,
    );
  }
  scope.compatible = () => false;
  await assert.rejects(
    run("b", async (child) => {
      issued.push(child);
      return child;
    }),
    denied,
  );
  assert.deepEqual([...closed], issued);
  assert.deepEqual(grants, [`${first}/a`]);
});

test("a folder choice belongs to one owner action, agent, assignment and Mac", async () => {
  const f = setup();
  const select = f.offer("a");
  const use = async (child: string) => child;
  for (const caller of ["a", "parent", "other-program"])
    await assert.rejects(f.run("a", use, select, caller), denied);
  await assert.rejects(f.run("b", use, select), denied);
  await assert.rejects(f.run("a", use, "device"), denied);
  f.replace();
  await assert.rejects(f.run("a", use, select), denied);
  const second = f.offer("a");
  f.assignments.set("a", new AbortController());
  await assert.rejects(f.run("a", use, second), denied);
  const current = f.offer("a");
  assert.deepEqual(f.grants, []);
  const child = await f.run("a", use, current);
  await assert.rejects(f.run("a", use, current), denied);
  assert.deepEqual(f.grants, [`${child}/a`]);
});

test("a changed assignment before reply or a rejected save cannot publish a child", async () => {
  const f = setup();
  await assert.rejects(
    f.run("a", async (child) => {
      f.assignments.set("a", new AbortController());
      return child;
    }),
    denied,
  );
  assert.equal(f.closed.size, 1);
  assert.equal(f.grants.length, 0);
  await assert.rejects(
    f.run(
      "b",
      async (child) => child,
      f.offer("b"),
      PERSON,
      () => {
        throw new Error("save failure");
      },
    ),
    /save failure/,
  );
  assert.equal(f.closed.size, 2);
  assert.equal(f.observers.size, 0);
});

test("Remove awaits the same live Mac after a child disconnect, never its replacement", async () => {
  const f = setup();
  const id = await f.run("a", async (child) => child);
  f.closed.add(id);
  const finish = barrier();
  let calls = 0;
  const remove = () =>
    f.access.remove("device", "a", id, async () => {
      calls++;
      await finish.wait;
      throw new Error("retirement failed");
    });
  const first = remove();
  assert.equal(calls, 1);
  await assert.rejects(remove(), denied);
  finish.open();
  await assert.rejects(first, /retirement failed/);
  await assert.rejects(remove(), /retirement failed/);
  assert.equal(calls, 2);
  f.replace();
  await remove();
  assert.equal(calls, 2);
});

function ownerSetup(save = () => {}) {
  const f = setup();
  const definition = {
    id: "work-folder",
    title: "Agent work folder",
    description: "Files",
    once: true,
    form: [],
    needs: [],
    gives: { slots: [{ name: "work_folder" }], skills: [], results: [] },
  };
  const issued: string[] = [];
  const provider = {
    actor: who.caller,
    call: {
      units: async () => ({ units: [definition] }),
      check: async () => ({ problems: [] }),
      apply: async ({ agent }: { agent: string }) => {
        await f.access.actors.get({ actorId: agent }, who);
        const child = await f.make();
        issued.push(child);
        return {
          instance: "opaque",
          connections: [{ slot: "work_folder", connection: child, target: "Agent work folder" }],
          results: [],
        };
      },
      remove: async () => ({}),
    },
  };
  const hub = {
    computers: f.access,
    nameOf: async (id: string) => id,
    slotsOf: async () => ({ bindings: [] }),
    openActors: async () => new Map(),
  };
  const common = {
    self: "manager",
    hub,
    records: f.records,
    creating: new Map(),
    exposed: () => [provider],
    nameOf: hub.nameOf,
    recordOf: (agent: string) => f.records.agents[agent],
    agentEnd: { changed: async () => {}, agentProviders: () => [] },
    library: { list: () => [], has: () => true },
    save,
    log: { warn() {}, error: assert.fail },
    fromEach: async (list: unknown[], read: (item: unknown) => Promise<unknown>) =>
      Promise.all(list.map(read)),
  };
  const capabilityEnd = createMounts(common as never);
  const build = createBuild({ ...common, capabilityEnd, shipped: [] } as never);
  const { agents } = createAnswers({
    ...common,
    capabilityEnd,
    hubEnd: hub,
    build,
    activity: { add() {} },
  } as never);
  const owner = { caller: PERSON };
  const input = { agent: "a", unit: { provider: f.offer("a"), unit: definition.id, values: {} } };
  return { f, provider, build, issued, definition, agents, owner, input };
}

test("only personal Setup can add and remove one folder, never the portable catalog or a controller", async () => {
  const { f, provider, build, issued, definition, agents, owner, input } = ownerSetup();
  assert(!(await build.catalog()).some(({ unit }) => unit.id === definition.id));
  assert((await build.plan([input.unit])).problems.length);
  for (const caller of ["parent", "program"])
    await assert.rejects(async () => agents.addUnit(input, { caller }), denied);
  await assert.rejects(
    async () => agents.addUnit({ ...input, unit: { ...input.unit, provider: who.caller } }, owner),
    denied,
  );
  await assert.rejects(async () =>
    agents.addUnit({ ...input, unit: { ...input.unit, values: { web: true } } }, owner),
  );
  assert.equal(issued.length, 0);
  const { instance } = await agents.addUnit(input, owner);
  assert.equal(issued.length, 1);
  assert.deepEqual(f.read("a"), { folders: [], held: { instance, name: "Mac", available: true } });
  assert.deepEqual(f.records.connections, {});
  await assert.rejects(async () => agents.addUnit(input, owner), denied);
  await assert.rejects(
    async () => agents.removeUnit({ agent: "a", instance }, { caller: "parent" }),
    denied,
  );
  const remove = async () => agents.removeUnit({ agent: "a", instance }, owner);
  let removing = 0;
  provider.call.remove = async () => {
    if (++removing === 1) throw new Refused("unknown", "Unconfirmed retirement.");
    return {};
  };
  await assert.rejects(remove(), { code: "unknown" });
  assert.equal(f.read("a").held?.instance, instance);
  assert.equal(f.read("a").held?.available, false);
  await remove();
  assert.equal(removing, 2);
  assert.deepEqual([...f.closed], issued);
  assert.notEqual(f.offer("a"), input.unit.provider);
});

test("a rejected save cannot publish or discard the folder row", async () => {
  let fail = true;
  const { f, agents, owner, input, issued, provider } = ownerSetup(() => {
    if (fail) throw new Error("save rejected");
  });
  const grant = f.scope.grant;
  f.scope.grant = (...args) => {
    assert.equal(f.read("a").held, undefined);
    grant(...args);
  };
  await assert.rejects(async () => agents.addUnit(input, owner), /save rejected/);
  assert.equal(f.read("a").held, undefined);
  assert.deepEqual([...f.closed], issued);
  fail = false;
  const { instance } = await agents.addUnit(input, owner);
  fail = true;
  const remove = async () => agents.removeUnit({ agent: "a", instance }, owner);
  await assert.rejects(remove(), /save rejected/);
  assert.equal(f.read("a").held?.instance, instance);
  assert.equal(f.read("a").held?.available, false);
  provider.call.remove = async () => assert.fail("cleanup was already acknowledged");
  fail = false;
  await remove();
  assert.equal(f.read("a").held, undefined);
  assert.equal(issued.length, 2);
});
