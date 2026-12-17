import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate } from "node:timers/promises";
import type { BindingRecord, Hub } from "@agentorg/hub";
import { agentExecution, capabilityProvider, llmSession, PERSON } from "@agentorg/interfaces";
import { describeInterface, type ExposedSlot } from "@agentorg/sdk";
import type { AgentData } from "../src/data.ts";
import { createExecutors } from "../src/executors.ts";

const roles = {
  execution: describeInterface(agentExecution),
  capabilities: describeInterface(capabilityProvider),
};
type Role = keyof typeof roles;
const slotOf = (actor: string, role: Role) => `${actor}_${role}`;

// A commit changes the grant immediately. The SDK can deliver slot changes later.
async function fixture(t: test.TestContext, hold?: () => Promise<void>) {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const grants = new Map<string, BindingRecord>();
  const slots = new Map<string, ExposedSlot>();
  const removed = new Set<(rows: readonly BindingRecord[]) => void>();
  const exposed = new Set<() => void>();
  const connected = new Set<(actor: string) => void>();
  const disconnected = new Set<(actor: string) => void>();
  const notices: (() => boolean)[] = [];
  const registered = new Set<string>();
  const lost: string[] = [];
  let placed = true;
  let restarted = false;
  let descriptions = 0;
  let inventories = 0;
  let writes = 0;
  const write = () => {
    writes++;
  };
  const changed = () => {
    for (const fn of [...exposed]) fn();
  };
  const flush = (count = notices.length) => {
    for (const notify of notices.splice(0, count)) if (notify()) changed();
  };
  function add(actor: string, role: Role, as?: string, hash?: string) {
    const existing = [...grants.values()].find((b) => b.provider === actor && b.export === role);
    if (existing && (!as || as === existing.slot)) return { slot: existing.slot, exposed: true };
    const slot = as ?? slotOf(actor, role);
    assert(!grants.has(slot));
    writes++;
    const described = roles[role];
    grants.set(slot, {
      consumer: "placement",
      provider: actor,
      slot,
      export: role,
      exposed: true,
      interface: described.id,
      madeBy: PERSON,
      at: "same",
    });
    announce(actor, role, slot, hash);
    return { slot, exposed: true };
  }
  function announce(actor: string, role: Role, slot: string, hash = roles[role].hash) {
    const handle: ExposedSlot = {
      slot,
      described: { ...roles[role], hash },
      provider: { actor, export: role },
      on: () => () => {},
      call: {
        async describe() {
          if (actor === "a" && ++descriptions === 1) await hold?.();
          return { creatable: { id: "toy" } };
        },
        async capabilities() {
          if (actor === "a") inventories++;
          return { capabilities: [] };
        },
      },
    };
    notices.push(() => {
      const here = slots.get(slot);
      if (
        here &&
        here.provider.actor === actor &&
        here.provider.export === role &&
        here.described.hash === hash
      )
        return false;
      // One bound notice can retire the previous handle and issue its replacement inline.
      if (slots.delete(slot)) changed();
      slots.set(slot, handle);
      return true;
    });
  }
  function remove(slot: string) {
    const row = grants.get(slot);
    assert(row);
    writes++;
    grants.delete(slot);
    notices.push(() => slots.delete(slot));
    for (const fn of [...removed]) fn([{ ...row }]);
  }
  const state = {
    actor: () => ({ state: "open" }),
    bindings: () => [...grants.values()].map((b) => ({ ...b })),
    declaration: (_actor: string, _side: string, name: Role) => ({ iface: roles[name] }),
    resolveCall: (consumer: string) => ({
      binding: { consumer, slot: "model", provider: "model", export: "session" },
      target: { iface: describeInterface(llmSession) },
    }),
    expose: (_caller: string, input: { provider: string; export: Role; as?: string }) =>
      add(input.provider, input.export, input.as),
    exposePair(
      caller: string,
      input: { provider: string; to: string; exports: readonly [Role, Role] },
    ) {
      assert.equal(caller, PERSON);
      assert.equal(input.to, "placement");
      for (const role of input.exports) add(input.provider, role);
    },
    unexpose: (_caller: string, _to: string, slot: string) => remove(slot),
    onBindingsRemoved(fn: (rows: readonly BindingRecord[]) => void) {
      removed.add(fn);
      return () => removed.delete(fn);
    },
    onBindingAdded: () => () => {},
    onActorClosed: () => () => {},
  };
  const hub = {
    state,
    connected: (actor: string) => actor !== "placement" || placed,
    onConnected(fn: (actor: string) => void) {
      connected.add(fn);
      return () => connected.delete(fn);
    },
    onDisconnected(fn: (actor: string) => void) {
      disconnected.add(fn);
      return () => disconnected.delete(fn);
    },
  } as unknown as Hub;
  function restartPlacement() {
    restarted = true;
    placed = false;
    for (const fn of disconnected) fn("placement");
    // The old channel discards its queue. A new channel starts from the current grants.
    notices.length = 0;
    for (const slot of slots.keys()) notices.push(() => slots.delete(slot));
    flush();
    placed = true;
    for (const fn of connected) fn("placement");
    for (const b of grants.values()) announce(b.provider, b.export as Role, b.slot);
    flush();
  }
  const data = {
    executors: () => [...registered],
    register(actor: string, keep: boolean) {
      writes++;
      if (keep) registered.add(actor);
      else registered.delete(actor);
    },
  } as unknown as AgentData;
  const executors = createExecutors(
    hub,
    "placement",
    data,
    {
      exposed: () => [...slots.values()],
      onExposed(fn) {
        exposed.add(fn);
        return () => exposed.delete(fn);
      },
    },
    {
      restore: async () => write(),
      release: async () => write(),
      offersChanged: write,
      lost: (actor) => lost.push(actor),
    },
  );
  const register = (actor: string) => {
    const done = executors.register(actor);
    flush();
    return done;
  };
  const ready = async () => {
    const before = [writes, descriptions, lost.length];
    const result = await executors.ready("a");
    assert.deepEqual([writes, descriptions, lost.length], before, "readiness changed the fixture");
    return result;
  };
  await register("b");
  const sibling = executors.get("b");
  assert(sibling);
  t.after(() => {
    const current = executors.get("b");
    executors.close();
    if (restarted) {
      assert(current && current !== sibling);
      assert.deepEqual(lost, ["b"]);
    } else assert(current === sibling && !lost.includes("b"), "the sibling changed");
    assert.equal(exposed.size + removed.size + connected.size + disconnected.size, 0);
  });
  return {
    data,
    executors,
    grants,
    slots,
    lost,
    register,
    add,
    announce,
    remove,
    flush,
    ready,
    restartPlacement,
    inventories: () => inventories,
    descriptions: () => descriptions,
  };
}

test("failed discovery preserves a replacement under the same slot", async (t) => {
  let entered!: () => void;
  let release!: () => void;
  const started = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const f = await fixture(t, async () => {
    entered();
    await held;
    throw new Error("description failed");
  });
  const failed = assert.rejects(f.register("a"));
  await started;
  const slot = slotOf("a", "execution");
  assert(f.grants.has(slotOf("a", "capabilities")));
  f.remove(slot);
  f.add("a", "execution");
  f.flush();
  assert(f.grants.has(slot));
  release();
  await failed;
  assert.equal(f.executors.get("a"), undefined);
  assert(f.grants.has(slot), "cleanup deleted the replacement");
});

for (const role of ["execution", "capabilities"] as const) {
  for (const scenario of ["same slot", "alternate slot", "early retry"] as const) {
    test(`removing the selected ${role} slot requires fresh discovery (${scenario})`, async (t) => {
      const f = await fixture(t);
      await f.register("a");
      const previous = f.executors.get("a");
      assert(previous);
      const slot = slotOf("a", role);
      const selected = role === "execution" ? previous.run : previous.plugins;
      assert.equal(selected, f.slots.get(slot)?.call);
      const alias = scenario === "alternate slot";
      if (alias) {
        f.add("a", role, "other");
        f.flush();
      }
      f.remove(slot);
      if (!alias) f.add("a", role);
      const before = f.executors.get("a") === previous;
      const staleReady = await f.ready();
      // An early retry may wait for the new slot or refuse until it arrives.
      const early = scenario === "early retry" ? f.executors.register("a") : undefined;
      f.flush();
      const after = f.executors.get("a") === previous;
      if (early) {
        try {
          await early;
        } catch (error) {
          assert(error instanceof Error && "code" in error && error.code === "not_connected");
          assert.equal(f.executors.get("a"), undefined);
          await f.register("a");
        }
      } else await f.register("a");
      const now = f.executors.get("a");
      assert(now);
      assert(await f.ready());
      const current = f.slots.get(alias ? "other" : slot)?.call;
      assert(current && current !== selected);
      const fresh = (role === "execution" ? now.run : now.plugins) === current;
      assert.deepEqual(
        { before, after, staleReady, discoveries: f.descriptions(), fresh, lost: f.lost },
        {
          before: false,
          after: false,
          staleReady: false,
          discoveries: 2,
          fresh: true,
          lost: ["a"],
        },
      );
    });
  }

  test(`removing an unused ${role} alias keeps the selected handle`, async (t) => {
    const f = await fixture(t);
    await f.register("a");
    const original = f.executors.get("a");
    f.add("a", role, "other");
    f.flush();
    f.remove("other");
    f.flush();
    assert(await f.ready());
    assert.equal(f.executors.get("a"), original);
    assert.equal(f.descriptions(), 1);
    assert.deepEqual(f.lost, []);
  });
}

test("readiness observes withdrawal without repairing it and explicit retry rediscovers", async (t) => {
  const f = await fixture(t);
  assert.equal(await f.ready(), false);
  await f.register("a");
  assert(await f.ready());
  f.remove(slotOf("a", "execution"));
  assert.equal(await f.ready(), false);
  f.flush();
  assert.equal(f.executors.get("a"), undefined);
  await f.register("a");
  assert(await f.ready());
  assert.equal(f.descriptions(), 2);
  assert.deepEqual(f.lost, ["a"]);
});

type Fixture = Awaited<ReturnType<typeof fixture>>;

function replaceBeforeDelivery(f: Fixture, role: Role, count: number) {
  f.add("a", role === "execution" ? "capabilities" : "execution");
  const { slot } = f.add("a", role);
  const first = assert.rejects(f.executors.register("a"), { code: "not_connected" });
  for (let i = 0; i < count; i++) {
    f.remove(slot);
    f.add("a", role);
  }
  assert(!f.slots.has(slot));
  return first;
}

async function assertCurrent(f: Fixture) {
  for (const role of ["execution", "capabilities"] as const) {
    const slot = slotOf("a", role);
    assert(f.grants.has(slot) && f.slots.has(slot));
  }
  await f.register("a");
  const current = f.executors.get("a");
  assert(current && (await f.ready()));
  assert.equal(current.run, f.slots.get(slotOf("a", "execution"))?.call);
  assert.equal(current.plugins, f.slots.get(slotOf("a", "capabilities"))?.call);
}

for (const role of ["execution", "capabilities"] as const) {
  const other = role === "execution" ? "capabilities" : "execution";
  for (const [change, actor, previous, update, batched] of [
    ["retained update", "a", role, true, false],
    ["ordered regrant", "a", role, false, false],
    ["batched actor change", "c", role, false, true],
    ["batched export change", "a", other, false, true],
  ] as const) {
    test(`discovery waits for the actual ${role} unbind (${change})`, async (t) => {
      const f = await fixture(t);
      const slot = slotOf("a", role);
      f.add("a", other);
      f.add(actor, previous, slot, "earlier");
      f.flush();
      assert.equal(f.slots.get(slot)?.described.hash, "earlier");

      // The compatible update, if any, precedes the withdrawal in the SDK queue.
      if (update) f.announce("a", role, slot);
      f.remove(slot);
      f.add("a", role);
      const discovery = f.executors.register("a", true);
      if (update) {
        f.flush(1);
        assert.equal(f.slots.get(slot)?.described.hash, roles[role].hash);
        await setImmediate();
        assert.deepEqual(
          [f.descriptions(), f.inventories(), !!f.executors.get("a")],
          [0, 0, false],
        );
      }
      if (!batched) {
        f.flush(1);
        assert(!f.slots.has(slot));
        await Promise.resolve(); // Separate channel headers dispatch in separate promise jobs.
      }
      f.flush();
      await discovery;
      const current = f.executors.get("a");
      assert(current && (await f.ready()));
      f.announce("a", role, slot); // The same schema returning keeps this handle.
      f.flush();
      assert.equal(f.executors.get("a"), current);
      assert.equal(role === "execution" ? current.run : current.plugins, f.slots.get(slot)?.call);
      assert.deepEqual([f.descriptions(), f.inventories(), f.lost], [1, 1, []]);
    });
  }

  for (const count of [1, 2]) {
    test(`early retry skips retired ${role} handles (withdrawals: ${count})`, async (t) => {
      const f = await fixture(t);
      const first = replaceBeforeDelivery(f, role, count);
      const attempts = [];
      const early = [];
      let successes = 0;
      for (let i = 0; i < count; i++) {
        attempts.push(
          f.executors.register("a").then(
            () => {
              successes++;
            },
            (error) => assert.equal(error.code, "not_connected"),
          ),
        );
        // The first delivery includes the uninterrupted role. Hold each following unbind.
        f.flush(i === 0 ? 2 : 1);
        assert(f.slots.has(slotOf("a", role)));
        await setImmediate();
        early.push({
          descriptions: f.descriptions(),
          inventories: f.inventories(),
          successes,
          published: !!f.executors.get("a"),
        });
        f.flush(1);
        assert(!f.slots.has(slotOf("a", role)));
        await setImmediate();
      }
      const premature = successes;
      f.flush(); // Only now is the replacement handle visible.
      await Promise.all([first, ...attempts]);
      await assertCurrent(f);
      assert.deepEqual(
        early,
        Array(count).fill({
          descriptions: 0,
          inventories: 0,
          successes: 0,
          published: false,
        }),
      );
      assert.equal(premature, 0);
      assert.equal(f.descriptions(), 1);
      assert.equal(f.inventories(), 1);
      assert.deepEqual(f.lost, []);
    });
  }

  test(`an undelivered unused ${role} alias leaves discovery alone`, async (t) => {
    const f = await fixture(t);
    f.add("a", "execution");
    f.add("a", "capabilities");
    f.add("a", role, "other");
    const first = f.executors.register("a");
    f.remove("other");
    f.flush(2);
    await setImmediate();
    const selected = f.executors.get("a");
    assert(selected);
    f.flush(1);
    await setImmediate();
    f.flush();
    await first;
    assert.equal(f.executors.get("a"), selected);
    assert(await f.ready());
    assert.equal(f.descriptions(), 1);
    assert.deepEqual(f.lost, []);
  });

  test(`placement loss discards undelivered ${role} notices before discovery`, async (t) => {
    const f = await fixture(t);
    const first = replaceBeforeDelivery(f, role, 2);
    const retry = assert.rejects(f.executors.register("a"), { code: "not_connected" });
    f.restartPlacement();
    await Promise.all([first, retry]);
    assert.equal(f.descriptions(), 0);
    assert.equal(f.inventories(), 0);
    assert.equal(f.executors.get("a"), undefined);
    await assertCurrent(f);
    assert.equal(f.descriptions(), 1);
    assert.equal(f.inventories(), 1);
  });
}

async function failedDetach(t: test.TestContext) {
  const f = await fixture(t);
  await f.register("a");
  const original = f.executors.get("a");
  assert(original);
  const grants = new Map(f.grants);
  const failure = new Error("Could not save the registration");
  t.mock.method(
    f.data,
    "register",
    () => {
      throw failure;
    },
    { times: 1 },
  );
  await assert.rejects(f.executors.detach("a"), (error) => error === failure);
  assert.equal(f.executors.get("a"), original);
  assert.deepEqual(f.grants, grants);
  assert.deepEqual(f.lost, []);
  return f;
}

test("a failed detach save leaves the registered executor ready", async (t) => {
  const f = await failedDetach(t);
  assert(await f.ready());
  assert(f.executors.list().some((entry) => entry.executor === "a" && entry.connected));
});

test("retrying a failed detach removes only the selected executor", async (t) => {
  const f = await failedDetach(t);
  await f.executors.detach("a");
  f.flush();
  assert.equal(f.executors.get("a"), undefined);
  assert.deepEqual(f.executors.list(), [{ executor: "b", connected: true }]);
  assert.deepEqual(f.lost, ["a"]);
  for (const role of ["execution", "capabilities"] as const) {
    assert(!f.grants.has(slotOf("a", role)));
    assert(f.grants.has(slotOf("b", role)));
  }
});
