// Actual disposable Hub transactions, synthetic hello declarations and no sockets.
import assert from "node:assert/strict";
import {
  copyFileSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { type Hub, HubState } from "@agentorg/hub";
import {
  agents,
  capabilityProvider,
  HUB,
  hubActors,
  hubBindings,
  hubGrants,
  PERSON,
  tools,
  unitProvider,
} from "@agentorg/interfaces";
import { describeInterface } from "@agentorg/sdk";
import { computerScope } from "../src/computer-scope.ts";
import { localComputer } from "../src/local-computer.ts";

function setup(t: test.TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "computer-scope-"));
  const state = HubState.open(dir);
  const manager = state.createActor(PERSON, {
    name: "Manager",
    bindings: ["actors", "grants", "bindings"].map((slot) => ({
      slot,
      provider: HUB,
      export: slot,
    })),
  }).actorId;
  const actors = describeInterface(hubActors);
  const owner = describeInterface(agents);
  state.declareExternal(manager, {
    slots: {
      actors,
      bindings: describeInterface(hubBindings),
      grants: describeInterface(hubGrants),
    },
    exports: { computerActors: actors, agents: owner },
  });
  state.declareExternal(PERSON, { slots: { agents: owner }, exports: {} });
  state.bind(PERSON, { consumer: PERSON, slot: "agents", provider: manager, export: "agents" });
  const online = new Set([manager]);
  const lost = new Set<(id: string) => void>();
  const disconnect = (id: string) => {
    online.delete(id);
    for (const end of lost) end(id);
  };
  const guards = new Map<string, (child: string, caller?: string, slot?: string) => boolean>();
  const localRoots = new Set<string>();
  const hub = {
    state,
    allowLocalFamily(root: string) {
      assert(!localRoots.has(root));
      localRoots.add(root);
      return () => localRoots.delete(root);
    },
    guardChildren(root: string, allow: (child: string, caller?: string, slot?: string) => boolean) {
      assert(!guards.has(root));
      guards.set(root, allow);
      return () => guards.delete(root);
    },
    connected: (id: string) => online.has(id),
    onDisconnected(fn: (id: string) => void) {
      lost.add(fn);
      return () => lost.delete(fn);
    },
  } as unknown as Hub;
  const agent = state.createActor(PERSON, { name: "Agent" }).actorId;
  const assignment = new AbortController();
  const scope = computerScope(hub, manager, (id) =>
    id === agent && !assignment.signal.aborted ? assignment.signal : undefined,
  );
  t.after(() => {
    scope.close();
    state.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const kit = {
    dirOf: (path: string) => join(dir, path),
    hubUrl: "",
    closers: [] as (() => Promise<void>)[],
  };
  const hello = (root: string) => {
    state.declareExternal(root, {
      slots: { actors },
      exports: {
        provider: describeInterface(unitProvider),
        capabilities: describeInterface(capabilityProvider),
      },
    });
    online.add(root);
  };
  const starts: string[] = [];
  const local = localComputer(hub, kit, scope);
  const start = async ({ actorId }: { actorId: string }) => {
    assert(localRoots.has(actorId));
    starts.push(actorId);
    hello(actorId);
    return { close: async () => disconnect(actorId) };
  };
  const activate = () => local.activate(start, new AbortController().signal);
  const prepare = () =>
    state.createStagedActor(PERSON, { name: "Computer", initialize: true }, ({ actorId }) => {
      state.reserveActorRoot(PERSON, actorId);
      scope.registration.prepare(actorId);
    }).actorId;
  const roles = (id: string) => state.bindings(id).filter((b) => b.consumer === manager);
  return {
    agent,
    manager,
    scope,
    prepare,
    state,
    kit,
    local,
    start,
    activate,
    hello,
    starts,
    roles,
    online,
    disconnect,
    guards,
    assignment,
    localRoots,
  };
}

for (const lost of ["provider", "capabilities", "actors"]) {
  test(`Local never recreates a withdrawn ${lost} grant or replaces its actor`, async (t) => {
    const f = setup(t);
    assert(!existsSync(f.kit.dirOf("computer.identity")));
    assert.equal(f.starts.length, 0);
    await f.activate();
    const [root] = f.starts;
    assert(root);
    assert.equal(f.state.reservedActor("desktop-local"), root);
    assert.equal(f.roles(root).length, 2);
    assert.equal(f.state.binding(root, "actors")?.provider, f.manager);
    assert.equal(f.state.holds(root, "actors"), false);
    await f.local.withdraw();
    assert(!f.scope.registration.ready(root));
    await f.activate();
    assert.deepEqual(f.starts, [root, root]);
    await f.local.withdraw();
    if (lost === "actors") f.state.unbind(PERSON, root, "actors");
    else {
      const binding = f.roles(root).find((b) => b.export === lost);
      assert(binding);
      f.state.unexpose(PERSON, f.manager, binding.slot);
    }
    const remaining = f.state.bindings(root);
    await assert.rejects(f.activate(), /verified/);
    assert.equal(f.starts.length, 2);
    assert.deepEqual(f.state.bindings(root), remaining);
  });
}

test("missing local keys and a closed reservation cannot authorize a replacement", async (t) => {
  const f = setup(t);
  await f.activate();
  const [root] = f.starts;
  assert(root);
  await f.local.withdraw();
  unlinkSync(f.kit.dirOf("computer.identity"));
  await assert.rejects(f.activate(), /verified/);
  f.state.closeActorFamily(PERSON, root);
  await assert.rejects(f.activate(), /verified/);
  assert.equal(f.starts.length, 1);
  assert.equal(f.state.reservedActor("desktop-local"), root);
});

test("an existing file alone cannot issue or be overwritten by Local", async (t) => {
  const f = setup(t);
  const file = f.kit.dirOf("computer.identity");
  writeFileSync(file, "interrupted", { mode: 0o600 });
  await assert.rejects(f.activate(), /verified/);
  assert.equal(f.state.reservedActor("desktop-local"), undefined);
  assert.equal(readFileSync(file, "utf8"), "interrupted");
  assert.equal(f.starts.length, 0);
});

for (const failure of ["interrupted", "replaced", "cancelled"]) {
  test(`a first Local hello that is ${failure} preserves evidence without registration or retry grants`, async (t) => {
    const f = setup(t);
    const file = f.kit.dirOf("computer.identity");
    const host = new AbortController();
    await assert.rejects(
      f.local.activate(async (input) => {
        if (failure === "interrupted") throw new Error("interrupted");
        const running = await f.start(input);
        if (failure === "replaced") {
          copyFileSync(file, `${file}.replacement`);
          renameSync(`${file}.replacement`, file);
        } else host.abort();
        return running;
      }, host.signal),
      /verified/,
    );
    const root = f.state.reservedActor("desktop-local");
    assert(root && existsSync(file));
    assert(!f.online.has(root));
    assert.deepEqual(f.roles(root), []);
    await f.activate();
    assert.equal(f.roles(root).length, 2);
    assert.equal(f.state.reservedActor("desktop-local"), root);
  });
}

test("a running Local control retires only its exact activation and checks the live caller", async (t) => {
  const f = setup(t);
  const host = new AbortController();
  let active!: (caller?: string) => boolean;
  let stopped = 0;
  await f.local.activate(async (input) => {
    active = input.ready;
    const running = await f.start(input);
    assert(!active());
    return {
      async close() {
        stopped++;
        await running.close();
      },
    };
  }, host.signal);
  assert(active(f.manager));
  assert(!active("other"));
  await assert.rejects(f.activate(), /verified/);
  host.abort();
  assert(!active());
  await f.local.withdraw();
  assert.equal(stopped, 1);
  await f.activate();
  assert(!active());
  const [root] = f.starts;
  assert(root && f.scope.registration.ready(root));
  await f.kit.closers.shift()?.();
  await assert.rejects(f.activate(), /verified/);
  assert.equal(f.online.size, 1);
});

test("a failed second route commits neither grant and preserves only the initial right", (t) => {
  const f = setup(t);
  const root = f.prepare();
  f.hello(root);
  const expose = f.state.expose.bind(f.state);
  f.state.expose = (caller, input) => {
    if (input.export === "capabilities") throw new Error("fabricated save failure");
    return expose(caller, input);
  };
  assert.throws(() => f.scope.registration.register(root), /fabricated/);
  f.state.expose = expose;
  assert.deepEqual(f.roles(root), []);
  f.scope.registration.register(root);
  assert(f.scope.registration.ready(root));
  assert.throws(() => f.scope.registration.register(root));
});

test("registered children lose their exact grants as one family and preserve another device", (t) => {
  const f = setup(t);
  const { register, ready } = f.scope.registration;
  const root = f.prepare();
  const other = f.prepare();
  for (const id of [root, other]) {
    f.hello(id);
    register(id);
    assert(ready(id));
  }
  const { agent } = f;
  const { actorId } = f.scope.authority.create(root, agent, "Files");
  f.state.declareExternal(actorId, { slots: {}, exports: { tools: describeInterface(tools) } });
  f.online.add(actorId);
  assert(f.scope.authority.compatible(actorId));
  f.scope.authority.grant(actorId, agent, "files", () => {});
  assert.equal(f.state.binding(agent, "files")?.provider, actorId);
  const before = f.state.bindings(other);
  f.state.closeActorFamily(PERSON, root);
  assert(!ready(root));
  assert.equal(f.state.actor(actorId).state, "closed");
  assert.equal(f.state.binding(agent, "files"), undefined);
  assert(ready(other));
  assert.deepEqual(f.state.bindings(other), before);
});

for (const loss of ["assignment", "child", "root", "roles", "tools", "owner", "off"]) {
  test(`a live work folder loses dispatch on ${loss}, before any later return`, async (t) => {
    const f = setup(t);
    await f.activate();
    const [root] = f.starts;
    assert(root);
    const { agent, scope, state } = f;
    const child = scope.authority.create(root, agent, "Files").actorId;
    const allow = f.guards.get(root);
    assert(allow);
    assert(allow(child));
    assert(!allow("other"));
    assert(!allow(child, agent, "work_folder"));
    state.declareExternal(child, { slots: {}, exports: { tools: describeInterface(tools) } });
    f.online.add(child);
    scope.authority.grant(child, agent, "work_folder", () => {
      assert(!allow(child, agent, "work_folder"));
    });
    assert(allow(child, agent, "work_folder"));
    assert(!allow(child, "other", "work_folder"));
    assert(!allow(child, agent, "other"));
    switch (loss) {
      case "assignment":
        f.assignment.abort();
        break;
      case "child":
        f.disconnect(child);
        break;
      case "root":
        f.disconnect(root);
        break;
      case "roles":
        state.unbind(PERSON, root, "actors");
        break;
      case "tools":
        state.unexpose(PERSON, agent, "work_folder");
        break;
      case "owner":
        state.unbind(PERSON, PERSON, "agents");
        break;
      case "off":
        await f.local.withdraw();
        break;
    }
    assert(!allow(child, agent, "work_folder"));
    assert.equal(state.actor(child).state, "closed");
    assert.equal(state.binding(agent, "work_folder"), undefined);
    await f.local.withdraw();
    assert.equal(f.localRoots.size, 0);
    if (loss === "off" || loss === "root") {
      await f.activate();
      assert(!f.guards.get(root)?.(child));
      assert(!f.guards.get(root)?.(child, agent, "work_folder"));
      assert.deepEqual(f.starts, [root, root]);
      await f.local.withdraw();
    }
  });
}

test("withdrawing every role before return never makes a reserved root fresh", (t) => {
  const f = setup(t);
  const root = f.prepare();
  f.hello(root);
  f.scope.registration.register(root);
  f.disconnect(root);
  for (const b of f.roles(root)) f.state.unexpose(PERSON, f.manager, b.slot);
  f.state.unbind(PERSON, root, "actors");
  f.hello(root);
  assert.throws(() => f.scope.registration.register(root));
  assert.equal(f.state.bindings(root).length, 0);
  assert(!f.guards.has(root));
});

test("Off supersedes a pending Local hello and waits for that connector to end", async (t) => {
  const f = setup(t);
  let entered!: () => void;
  let resume!: () => void;
  const pending = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const finish = new Promise<void>((resolve) => {
    resume = resolve;
  });
  let ended = 0;
  const started = f.local.activate(async (input) => {
    const opened = await f.start(input);
    entered();
    await finish;
    assert(input.signal.aborted);
    assert(!input.ready());
    return {
      async close() {
        ended++;
        await opened.close();
      },
    };
  }, new AbortController().signal);
  await pending;
  const stopping = f.local.withdraw();
  assert.equal(f.localRoots.size, 0);
  await assert.rejects(f.activate(), /verified/);
  resume();
  await Promise.all([assert.rejects(started, /verified/), stopping]);
  assert.equal(ended, 1);
  const [root] = f.starts;
  assert(root);
  assert.deepEqual(f.roles(root), []);
  assert(!f.scope.registration.ready(root));
  await f.activate();
  assert.deepEqual(f.starts, [root, root]);
  assert(f.scope.registration.ready(root));
  await f.local.withdraw();
});

test("a reactivated root cannot admit or retain a child left by an earlier run", (t) => {
  const f = setup(t);
  const root = f.prepare();
  f.hello(root);
  f.scope.registration.register(root);
  f.disconnect(root);
  const old = f.state.createChildActor(f.manager, root, { name: "Old" }).actorId;
  f.hello(root);
  f.scope.registration.register(root);
  assert.equal(f.state.actor(old).state, "closed");
  assert.equal(f.guards.get(root)?.(old), false);
});

test("loss and rejected Remove keep cleanup bound to the issuing activation", async (t) => {
  const f = setup(t);
  await f.activate();
  const [root] = f.starts;
  assert(root);
  const { authority } = f.scope;
  const allow = f.guards.get(root);
  assert(allow);
  const child = authority.create(root, f.agent, "Files").actorId;
  f.state.declareExternal(child, { slots: {}, exports: { tools: describeInterface(tools) } });
  f.online.add(child);
  authority.grant(child, f.agent, "work_folder", () => {});
  assert(allow(child, f.agent, "work_folder"));
  let calls = 0;
  const release = (agent: string) =>
    authority.release(root, child, agent, async () => {
      calls++;
      assert(!allow(child, f.agent, "work_folder"));
      assert(!authority.held(root, child, f.agent, "work_folder"));
      f.disconnect(child);
      throw new Error("retirement pending");
    });
  await assert.rejects(release("another"), { code: "forbidden" });
  assert(allow(child, f.agent, "work_folder"));
  await assert.rejects(release(f.agent), /retirement pending/);
  assert.equal(f.state.actor(child).state, "closed");
  await assert.rejects(release(f.agent), /retirement pending/);
  assert.equal(calls, 2);
  await f.local.withdraw();
  await f.activate();
  await release(f.agent);
  assert.equal(calls, 2);
  await f.local.withdraw();
});

for (const reject of [false, true]) {
  test(`Off waits for connector retirement and ${reject ? "blocks return on failure" : "allows deliberate return"}`, async (t) => {
    const f = setup(t);
    let finish!: () => void;
    const pending = new Promise<void>((resolve) => {
      finish = resolve;
    });
    await f.local.activate(async (input) => {
      const opened = await f.start(input);
      return {
        async close() {
          await pending;
          await opened.close();
          if (reject) throw new Error("retirement failed");
        },
      };
    }, new AbortController().signal);
    const [root] = f.starts;
    assert(root);
    let done = false;
    const stopping = f.local.withdraw().then(() => {
      done = true;
    });
    assert(!f.scope.registration.ready(root));
    await assert.rejects(f.activate(), /verified/);
    assert(!done);
    finish();
    if (reject) {
      await assert.rejects(stopping, /retirement failed/);
      await assert.rejects(f.local.withdraw(), /retirement failed/);
      await assert.rejects(f.activate(), /verified/);
    } else {
      await stopping;
      assert(done);
      await f.activate();
      await f.local.withdraw();
    }
  });
}
