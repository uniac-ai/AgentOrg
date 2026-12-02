// Mounting capabilities on a living agent: the person, programs and an agent's control mount and
// unmount them, the tree its settings give, and agents kept by a release before.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { PERSON } from "@agentorg/hub";
import { agents, capabilityProvider, chat, type Template2 } from "@agentorg/interfaces";
import { describeInterface, Refused, type Slot } from "@agentorg/sdk";
import { connect } from "@agentorg/sdk/client";
import type { z } from "zod";
import {
  agentSettings2,
  agents2Caller,
  CONTROL,
  delegating,
  GITHUB,
  MEMORY,
  type Root,
  readSkill,
  refused,
  SKILL,
  settingsRead,
  setup,
  TIDY_HELD,
  type ToolCalls,
  type ToolsCalls,
  until,
} from "./manager-kit.ts";

type AgentsCalls = Slot<typeof agents>["call"];

/** Another program on the Hub, bound to management's `agents`, and the agent reaching it itself. */
async function mountCallers(
  s: Awaited<ReturnType<typeof setup>>,
  t: test.TestContext,
  agent: string,
) {
  const appActor = s.hub.state.createActor(PERSON, {
    name: "An app",
    bindings: [{ slot: "agents", provider: s.management.actorId, export: "agents" }],
  });
  const app = await connect({
    hubUrl: s.hubUrl,
    actorId: appActor.actorId,
    credential: appActor.credential as string,
    slots: { agents },
  });
  t.after(() => app.close());
  await until(() => app.slots.agents.bound);
  // The agent's own reach to management, bound by hand: making it is a capability's to do.
  await s.person.slots.grants.call.expose({
    provider: s.management.actorId,
    export: "agents",
    to: agent,
    as: "agents",
  });
  const itself = await s.exposedTo<AgentsCalls>(agent, "agents");
  return { app: app.slots.agents.call, appActor: appActor.actorId, itself };
}

test("the person and another program each list what may be mounted, mount a capability on a running agent and take it off, and get gives both the same tree; an agent bound to agents@1 is refused every call", async (t) => {
  const s = await setup(t);
  const agent = await s.makeStack([]);
  const { app, appActor, itself } = await mountCallers(s, t, agent);
  const callers = [
    { calls: s.calls.agents, by: s.callerActor.actorId },
    { calls: app, by: appActor },
  ];
  // Each is given every capability on offer, naming its provider.
  // Control's arguments are management's: its AgentOrg control unit's form.
  const form = (await s.calls.agents.units({})).units.find(
    (one) => one.provider === s.management.actorId && one.id === "control",
  )?.form;
  for (const { calls, by } of callers) {
    const listed = (await calls.capabilities({})).capabilities;
    const controlArguments = listed.find((one) => one.id === "control")?.arguments as unknown as {
      type: "object";
      properties: Record<string, unknown>;
    };
    assert.deepEqual(
      Object.keys(controlArguments.properties),
      form?.map((field) => field.id),
    );
    assert.deepEqual(
      listed,
      [MEMORY, GITHUB, { ...CONTROL, arguments: controlArguments }].map((one) => ({
        ...one,
        provider: s.agentActor.actorId,
      })),
      by,
    );
  }
  const plugins = async () => (await settingsRead(s.agentChannel(agent))).held;
  for (const { calls, by } of callers) {
    const heard = s.listed(agent);
    const made = await calls.mount({
      agent,
      provider: s.agentActor.actorId,
      capability: "memory",
      arguments: {},
    });
    assert.ok("mounted" in made, by);
    assert.deepEqual(s.given.mounted.at(-1), { agent, capability: "memory", arguments: {} });
    // Its executor holds it from the agent's settings, and was told to read them again.
    assert.deepEqual(await plugins(), [
      {
        mounted: made.mounted,
        capability: "memory",
        arguments: {},
        provider: s.agentActor.actorId,
      },
    ]);
    await until(() => s.listed(agent) > heard);
    const tree = [
      {
        mounted: made.mounted,
        provider: s.agentActor.actorId,
        capability: "memory",
        title: "Memory",
        arguments: {},
        by,
        state: "mounted",
        children: [TIDY_HELD],
      },
    ];
    for (const one of callers)
      assert.deepEqual((await one.calls.get({ agent })).mounted, tree, `${by}, read by ${one.by}`);

    await calls.unmount({ agent, mounted: made.mounted });
    assert.equal(s.given.unmounted.at(-1)?.agent, agent);
    assert.deepEqual(await plugins(), []);
    for (const one of callers) assert.deepEqual((await one.calls.get({ agent })).mounted, []);
  }
  // All of it is the person's: an agent reaches it through its control's tools. Being bound to
  // agents@1 gives it nothing.
  const others: [string, () => Promise<unknown>][] = [
    ["get", () => itself.get({ agent })],
    ["capabilities", () => itself.capabilities({})],
    [
      "mount",
      () =>
        itself.mount({
          agent,
          provider: s.agentActor.actorId,
          capability: "memory",
          arguments: {},
        }),
    ],
    ["unmount", () => itself.unmount({ agent, mounted: "memory" })],
    ["list", () => itself.list({})],
    ["units", () => itself.units({})],
    ["templates", () => itself.templates({})],
    ["create", () => itself.create({ stack: { base: s.base, units: [] }, name: "Kit" } as never)],
    ["stop", () => itself.stop({ agent })],
    ["remove", () => itself.remove({ agent })],
    ["setModel", () => itself.setModel({ agent })],
    ["expose", () => itself.expose({ agent, skill: "notes" })],
    [
      "addUnit",
      () => itself.addUnit({ agent, unit: { provider: s.management.actorId, unit: "memory" } }),
    ],
    ["activity", () => itself.activity({})],
  ];
  for (const [method, call] of others) await assert.rejects(call(), refused("forbidden"), method);
  assert.equal((await s.calls.agents.get({ agent })).status.state, "running");
});

test("an agent's settings give the tree of what it holds: management's own roots, its control, its capabilities' plugins, then what was mounted on it", async (t) => {
  const s = await delegating(t);
  const { agent: parent, tools } = await s.parent({ templates: ["helper"] });
  const child = await s.made(tools, "create_helper", {
    name: "Kid",
    purpose: "Do the small part.",
  });
  await s.calls.skills.add({ files: { "SKILL.md": SKILL("notes") } });
  await s.calls.agents.expose({ agent: child, skill: "notes" });
  await s.calls.agents.addUnit({ agent: child, unit: s.own("memory", {}) } as never);
  const made = await s.calls.agents.mount({
    agent: child,
    provider: s.agentActor.actorId,
    capability: "github",
    arguments: { owner: "o", token: "tok-1" },
  });
  assert.ok("mounted" in made);
  const executor = s.agentActor.actorId;
  // What it is told and its skills name no provider; the rest are its executor's to hold, the
  // secret left out.
  assert.deepEqual((await s.agentChannel(child).slots.settings.call.get({})).mounted, [
    {
      mounted: "instructions",
      capability: "instructions",
      arguments: {
        text: `Be plain.\n\nWhat you are for: Do the small part.\n\nYou were made by the agent "Parent" (${parent}). Its messages to you say they are from ${parent}.`,
      },
    },
    {
      mounted: "skills",
      capability: "skills",
      arguments: { skills: [{ name: "notes", description: "The notes skill." }] },
    },
    { mounted: "memory", capability: "memory", arguments: {}, provider: executor },
    { mounted: made.mounted, capability: "github", arguments: { owner: "o" }, provider: executor },
  ]);
  // Its control unit is its control, after management's own, which tell it what it can mount.
  assert.deepEqual(
    (await s.agentChannel(parent).slots.settings.call.get({})).mounted.map((root) => [
      root.mounted,
      root.provider,
    ]),
    [
      ["instructions", undefined],
      ["skills", undefined],
      ["offered", undefined],
      ["control", executor],
    ],
  );
});

test("no one mounts or unmounts management's own roots, and what came with a unit goes with the unit", async (t) => {
  const s = await delegating(t);
  const { agent, tools } = await s.parent({ templates: ["helper"] });
  await s.calls.agents.addUnit({ agent, unit: s.own("memory", {}) } as never);
  const tree = async () => (await s.agentChannel(agent).slots.settings.call.get({})).mounted;
  const before = await tree();
  // The agent, through its control's tools: none of them is on offer to it.
  const itself = {
    mount: ({ capability }: { capability: string }) =>
      tools.call({
        name: "capability_mount",
        arguments: { provider: s.agentActor.actorId, capability },
      }),
    unmount: ({ mounted }: { mounted: string }) =>
      tools.call({ name: "capability_unmount", arguments: { mounted } }),
  };
  for (const [by, calls] of [
    ["the person", s.calls.agents],
    ["the agent", itself],
  ] as const) {
    for (const capability of ["instructions", "skills", "offered"]) {
      await assert.rejects(
        calls.mount({ agent, provider: s.agentActor.actorId, capability, arguments: {} }),
        (error: Error) =>
          calls === itself
            ? refused("unknown")(error) &&
              error.message ===
                `No capability ${capability} of ${s.agentActor.actorId} is on offer.`
            : refused("forbidden")(error) &&
              error.message ===
                `${capability} is management's own: it is never mounted or unmounted.`,
        `${by} mounting ${capability}`,
      );
      await assert.rejects(
        calls.unmount({ agent, mounted: capability }),
        (error: Error) =>
          refused("forbidden")(error) &&
          error.message === `${capability} is management's own: it is never mounted or unmounted.`,
        `${by} unmounting ${capability}`,
      );
    }
    for (const mounted of ["control", "memory"])
      await assert.rejects(
        calls.unmount({ agent, mounted }),
        (error: Error) =>
          refused("state")(error) && error.message === "This came with a unit: remove the unit.",
        `${by} unmounting ${mounted}`,
      );
  }
  assert.deepEqual(await tree(), before);
  assert.deepEqual(s.given.mounted, []);
});

test("an agent holding control reaches management's agents@1 no more: what a release before exposed to it is refused every call, and goes as management starts; another program bound to it keeps it", async (t) => {
  const s = await delegating(t);
  const { agent, tools } = await s.parent({ templates: ["helper"] });
  const plain = await s.makeStack([], "Plain");
  const reach = async (of = agent) =>
    (await s.bindingsOf(of))
      .filter((b) => b.consumer === of && b.slot === "agents")
      .map((b) => `${b.provider} ${b.export} ${b.interface}`);
  assert.deepEqual(await reach(), []);
  // Its control is management's tools: its control unit's, and control's own three.
  assert.deepEqual((await s.names(tools)).slice(-3), [
    "capability_list",
    "capability_mount",
    "capability_unmount",
  ]);
  // As a release before left it: management's agents@1 exposed to it beside its control unit.
  await s.person.slots.grants.call.expose({
    provider: s.management.actorId,
    export: "agents",
    to: agent,
    as: "agents",
  });
  assert.deepEqual(await reach(), [`${s.management.actorId} agents agents@1`]);
  const itself = await s.exposedTo<AgentsCalls>(agent, "agents");
  await assert.rejects(itself.get({ agent: plain }), refused("forbidden"));
  await assert.rejects(itself.capabilities({}), refused("forbidden"));
  // The agent's page shows its control unit's slot as before, and nothing of this.
  assert.deepEqual(
    (await s.calls.agents.get({ agent })).mcp.map((one) => one.slot),
    ["control"],
  );
  // Another program bound to agents@1 is no agent: what it is bound to stays.
  const program = s.hub.state.createActor(PERSON, {
    name: "An app",
    bindings: [{ slot: "agents", provider: s.management.actorId, export: "agents" }],
  });
  // Management starts, and takes it off the agent; once gone, a start changes nothing.
  for (const _ of [1, 2]) {
    await s.restart(() => {});
    for (let i = 0; (await reach()).length > 0; i++) {
      assert.ok(i < 300, "it was never taken off");
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  }
  assert.deepEqual(await reach(plain), []);
  assert.deepEqual(await reach(program.actorId), [`${s.management.actorId} agents agents@1`]);
  // What it keeps is its control: what it can mount told in its list, and its tools to mount.
  await until(() => {
    const list = s.given.lists.filter((one) => one.agent === agent).at(-1)?.mounted as
      | { capability: string; arguments: { text?: string } }[]
      | undefined;
    const offered = list?.find((one) => one.capability === "offered");
    return offered?.arguments.text?.startsWith("## Capabilities\n") === true;
  });
  const again = await s.exposedTo<ToolCalls>(agent, "control");
  assert.ok((await s.names(again)).includes("capability_mount"));
  assert.deepEqual(
    s.warned.filter(({ line }) => line.includes("agents@1")),
    [],
  );
});

test("an agent's control lists, mounts and unmounts through management's tools, on itself and on an agent it made and on no other, answered and refused as its control was; each mount and unmount is kept in the control log as the agent's", async (t) => {
  const s = await delegating(t);
  const { agent, tools } = await s.parent({ templates: ["helper"] });
  const kid = await s.made(tools, "create_helper", { name: "Kid", purpose: "Be mounted on." });
  const other = await s.makeStack([], "Other");
  const provider = s.agentActor.actorId;
  const call = async (name: string, args: object) =>
    JSON.parse((await tools.call({ name, arguments: args })).output);
  const refusal = (name: string, args: object) =>
    tools.call({ name, arguments: args }).then(
      () => assert.fail(`${name} was answered`),
      (error: Error & { code?: string }) => [error.code, error.message],
    );
  // What it can mount, each naming its provider, and what is mounted on it.
  const listed = await call("capability_list", {});
  assert.deepEqual(
    listed.capabilities.map((one: { id: string; provider: string }) => [one.id, one.provider]),
    [
      ["memory", provider],
      ["github", provider],
      ["control", provider],
    ],
  );
  assert.deepEqual(listed.mounted, []);
  // On itself, and on the agent it made: mounted as its own, and taken off.
  for (const on of [agent, kid]) {
    const whose = on === agent ? {} : { agent: on };
    const made = await call("capability_mount", { ...whose, provider, capability: "memory" });
    assert.match(made.mounted, /^mnt_/);
    const [root] = (await s.calls.agents.get({ agent: on })).mounted ?? [];
    assert.deepEqual([root?.capability, root?.by], ["memory", agent]);
    assert.deepEqual(
      (await call("capability_list", whose)).mounted.map((one: { mounted: string }) => one.mounted),
      [made.mounted],
    );
    assert.deepEqual(await call("capability_unmount", { ...whose, mounted: made.mounted }), {});
    assert.deepEqual((await s.calls.agents.get({ agent: on })).mounted, []);
    const { entries } = await s.calls.agents.activity({ agent: on });
    assert.deepEqual(
      entries
        .filter((one) => one.tool === "agent_mount" || one.tool === "agent_unmount")
        .map(({ tool, caller, target, outcome }) => [tool, caller, target, outcome]),
      [
        ["agent_unmount", agent, on, "done"],
        ["agent_mount", agent, on, "done"],
      ],
    );
  }
  // On an agent it didn't make, or one there isn't: refused, and its provider is asked nothing.
  const asked = s.given.mounted.length;
  for (const name of ["capability_list", "capability_mount", "capability_unmount"])
    assert.deepEqual(
      await refusal(name, { agent: other, provider, capability: "memory", mounted: "mnt_x" }),
      [
        "forbidden",
        `You can mount and unmount only on yourself and on agents you made, and you didn't make ${other}.`,
      ],
    );
  assert.deepEqual(await refusal("capability_list", { agent: "act_none" }), [
    "unknown",
    "Management has no agent act_none.",
  ]);
  // What isn't on offer, and what needs a key, which it never holds.
  assert.deepEqual(await refusal("capability_mount", { provider, capability: "search" }), [
    "unknown",
    `No capability search of ${provider} is on offer.`,
  ]);
  for (const given of [{ owner: "o" }, { owner: "o", token: "tok" }])
    assert.deepEqual(
      await refusal("capability_mount", { provider, capability: "github", arguments: given }),
      [
        "needs_key",
        "GitHub needs a key, which you don't hold and can't be given here: only the person gives it, in Setup. Nothing was mounted. Tell them, in your own words, that you need their key for GitHub, given in Setup.",
      ],
    );
  assert.equal(s.given.mounted.length, asked);
  // What its provider finds wrong with the arguments is refused as invalid, the problems said.
  s.script.mountProblems = [{ path: "/x", message: "No x." }];
  assert.deepEqual(await refusal("capability_mount", { provider, capability: "memory" }), [
    "invalid",
    JSON.stringify({ problems: [{ path: "/x", message: "No x." }] }),
  ]);
});

test("what is on offer reaches an agent holding control in what is mounted on it, with what it holds said as mounted: again as that changes, as a capability provider comes, and as management starts", async (t) => {
  const s = await delegating(t);
  const { agent } = await s.parent({ templates: ["helper"] });
  const plain = await s.makeStack([], "Plain");
  type Root = { capability: string; arguments: Record<string, unknown> };
  /** What a list it was given tells of what it can mount, in its control's arguments. */
  const toldIn = (mounted: unknown[]) =>
    (mounted as Root[]).find((one) => one.capability === "offered")?.arguments.text;
  const told = (of = agent) =>
    toldIn(s.given.lists.filter((one) => one.agent === of).at(-1)?.mounted ?? []);
  const words = (...lines: string[]) =>
    [
      "## Capabilities",
      "A capability gives you more to do and know, from your next message. Mount one on yourself with control__capability_mount when what you're asked needs it, and take it off with control__capability_unmount.",
      ...lines,
    ].join("\n");
  const github = "- github (GitHub): Its repositories, as functions.";
  const control = "- control (Control, mounted): It mounts and unmounts capabilities.";
  await until(
    () => told() === words("- memory (Memory): It remembers what you tell it to.", github, control),
  );
  // One without control is told none.
  assert.equal(told(plain), undefined);
  // Memory mounted on it: said as mounted.
  await s.calls.agents.mount({
    agent,
    provider: s.agentActor.actorId,
    capability: "memory",
    arguments: {},
  });
  const memory = "- memory (Memory, mounted): It remembers what you tell it to.";
  assert.equal(told(), words(memory, github, control));
  // A capability provider comes: what it offers is told too.
  await outsideProvider(s, t);
  const all = words(
    memory,
    github,
    control,
    "- server (Server): A server.",
    "- printer (Printer): A printer.",
  );
  await until(() => told() === all);
  // Management starts again: its provider is given the list anew, which says it once the providers
  // are there again.
  const before = s.given.lists.length;
  await s.restart(() => {});
  await until(() =>
    s.given.lists.slice(before).some((one) => one.agent === agent && toldIn(one.mounted) === all),
  );
});

test("an agent made before skills were tools, its settings slot bound to management's agent.settings@2, loses that binding as management starts without the export, and has management's skill tools there once it is back without the slot", async (t) => {
  const s = await setup(t);
  const agent = await s.makeStack([], "Elder");
  await s.calls.skills.add({ files: { "SKILL.md": SKILL("notes") } });
  await s.calls.agents.expose({ agent, skill: "notes" });
  const { state } = s.hub;
  const self = s.management.actorId;
  const at = async () =>
    (await s.bindingsOf(agent))
      .filter((b) => b.consumer === agent && b.slot === "settings")
      .map((b) => `${b.provider} ${b.export} ${b.interface}`);
  // What of the Hub names the contract: a declaration of management's, or of the agent's own slot,
  // and any binding.
  const named = () => [
    ...state
      .exports()
      .filter((one) => one.interface.startsWith("agent.settings@"))
      .map((one) => `${one.actor} exports ${one.export} ${one.interface}`),
    ...(state.declaration(agent, "slot", "settings")?.iface.id.startsWith("agent.settings@")
      ? [`${agent} declares settings`]
      : []),
    ...state
      .bindings()
      .filter((b) => b.export === "settings" && b.provider === self)
      .map((b) => `${b.consumer} ${b.slot} bound to ${b.provider} ${b.export}`),
  ];
  // As a release before left it: its executor declares the slot, and management, the export of the
  // same name, the one bound to the other.
  await s.rejoin(agent, chat, {}, { settings: agentSettings2 });
  const before = s.warned.length;
  /** What management warned of since, of the slot or of reaching its skill tools there. */
  const warnedOfIt = () =>
    s.warned
      .slice(before)
      .map(({ line }) => line)
      .filter((line) => /settings|already has a slot|Reaching management for skills/.test(line));
  await s.restart(async () => {
    const declared = (side: "slot" | "export", name: string) => {
      const iface = state.declaration(self, side, name)?.iface;
      assert.ok(iface, `management declares its ${side} ${name}`);
      return iface;
    };
    state.declareExternal(self, {
      slots: Object.fromEntries(
        ["actors", "grants", "bindings"].map((name) => [name, declared("slot", name)]),
      ),
      exports: {
        ...Object.fromEntries(
          state.exports(self).map((one) => [one.export, declared("export", one.export)]),
        ),
        settings: describeInterface(agentSettings2),
      },
    });
    state.bind(PERSON, { consumer: agent, slot: "settings", provider: self, export: "settings" });
    assert.deepEqual(await at(), [`${self} settings agent.settings@2`]);
    assert.equal(named().length, 3);
  });
  // Management of this release starts without the export: the Hub drops it, with the binding.
  // The slot is the agent's own until it is back, and is left, with no word of it.
  await new Promise((later) => setTimeout(later, 200));
  assert.deepEqual(named(), [`${agent} declares settings`]);
  assert.deepEqual(await at(), []);
  assert.deepEqual(warnedOfIt(), []);
  // Back as this release's executor, with no such slot: management exposes its skill tools there,
  // through which it reads its skills, and nothing of the Hub names the contract.
  await s.rejoin(agent, chat);
  await until(async () => (await at()).some((one) => one.includes("skillTools")));
  assert.deepEqual(await at(), [`${self} skillTools tools@1`]);
  assert.deepEqual(named(), []);
  const reads = await s.exposedTo<ToolsCalls>(agent, "settings");
  assert.match((await readSkill(reads, { name: "notes" })).output, /Use it well/);
  assert.deepEqual(warnedOfIt(), []);
});

test("an agent of a release before, away as management starts with its own settings slot still declared, is owed its list until it is back, and is given it then only once management's skill tools and its control's tools are exposed to it", async (t) => {
  const s = await delegating(t);
  const { agent } = await s.parent({ templates: ["helper"] });
  await s.calls.skills.add({ files: { "SKILL.md": SKILL("notes") } });
  await s.calls.agents.expose({ agent, skill: "notes" });
  const { state } = s.hub;
  const self = s.management.actorId;
  // As a release before left it, and away: its executor declared the slot, and management the
  // export of the same name, the one bound to the other.
  await s.rejoin(agent, chat, {}, { settings: agentSettings2 });
  s.leave(agent);
  await until(() => !s.hub.connected(agent));
  const before = s.listed(agent);
  await s.restart(async () => {
    const declared = (side: "slot" | "export", name: string) => {
      const iface = state.declaration(self, side, name)?.iface;
      assert.ok(iface, `management declares its ${side} ${name}`);
      return iface;
    };
    state.declareExternal(self, {
      slots: Object.fromEntries(
        ["actors", "grants", "bindings"].map((name) => [name, declared("slot", name)]),
      ),
      exports: {
        ...Object.fromEntries(
          state.exports(self).map((one) => [one.export, declared("export", one.export)]),
        ),
        settings: describeInterface(agentSettings2),
      },
    });
    state.bind(PERSON, { consumer: agent, slot: "settings", provider: self, export: "settings" });
  });
  // Management of this release has started: the slot is still the agent's own, and its list is
  // owed, not given.
  await new Promise((later) => setTimeout(later, 200));
  assert.equal(state.declaration(agent, "slot", "settings")?.dynamic, false);
  assert.equal(s.listed(agent), before, "no list while its own settings slot is declared");
  // Back as this release's executor, with no such slot: its tools are exposed, then its list given.
  await s.rejoin(agent, chat);
  await until(() => s.listed(agent) > before);
  const asListed = s.given.exposedAtList.filter((one) => one.agent === agent).slice(before);
  for (const { exposed } of asListed) {
    assert.ok(exposed.includes("settings skillTools"), exposed.join(", "));
    assert.ok(exposed.includes("control tools"), exposed.join(", "));
  }
});

test("an agent whose settings slot another connection holds is given its list all the same, without management's skill tools, and management says why", async (t) => {
  const s = await setup(t);
  const agent = await s.makeStack([], "Busy");
  await s.calls.skills.add({ files: { "SKILL.md": SKILL("notes") } });
  await s.calls.agents.expose({ agent, skill: "notes" });
  const { state } = s.hub;
  const self = s.management.actorId;
  // Another of management's exports holds the slot: nothing of management's start clears it.
  const [before, lists] = [s.warned.length, s.listed(agent)];
  await s.restart(() => {
    state.unexpose(PERSON, agent, "settings");
    state.expose(PERSON, { provider: self, export: "tools", to: agent, as: "settings" });
  });
  await until(() => s.listed(agent) > lists);
  assert.ok(
    s.warned
      .slice(before)
      .some(({ line }) =>
        line.startsWith("Giving an agent its list without management's skill tools"),
      ),
  );
  const last = s.given.exposedAtList.findLast((one) => one.agent === agent);
  assert.ok(last?.exposed.includes("settings tools"), last?.exposed.join(", "));
  assert.ok(!last?.exposed.includes("settings skillTools"));
});

test("control mounted on an agent reaches management's tools at control for as long as it is there, and never agents@1, and an agent holds one control", async (t) => {
  const s = await delegating(t);
  const agent = await s.makeStack([], "Plain");
  const reach = async () =>
    (await s.bindingsOf(agent))
      .filter((b) => b.consumer === agent && ["agents", "control"].includes(b.slot))
      .map((b) => `${b.slot} ${b.provider} ${b.export}`);
  const reached = [`control ${s.management.actorId} tools`];
  const control = {
    agent,
    provider: s.agentActor.actorId,
    capability: "control",
    arguments: { templates: ["helper"] },
  };
  assert.deepEqual(await reach(), []);
  const made = await s.calls.agents.mount(control);
  assert.ok("mounted" in made);
  assert.deepEqual(await reach(), reached);
  // One control: mounted again, it is refused, and so is its control unit, which gives the same.
  await assert.rejects(s.calls.agents.mount(control), refused("state"));
  await assert.rejects(
    s.calls.agents.addUnit({ agent, unit: s.agentsUnit({ templates: ["helper"] }) } as never),
    (error: Error) => /The name control is already taken/.test(error.message),
  );
  assert.deepEqual(await reach(), reached);
  // Taken off, it reaches management no more.
  await s.calls.agents.unmount({ agent, mounted: made.mounted });
  assert.deepEqual(await reach(), []);
  const { agent: parent } = await s.parent({ templates: ["helper"] });
  await assert.rejects(
    s.calls.agents.mount({ ...control, agent: parent }),
    (error: Error) => refused("state")(error) && error.message === "It holds a Control already.",
  );
});

test("a capability is held once, and one its provider doesn't make isn't kept", async (t) => {
  const s = await setup(t);
  const agent = await s.makeStack([]);
  const mount = (capability: string, args: Record<string, string> = {}, on = agent) =>
    s.calls.agents.mount({
      agent: on,
      provider: s.agentActor.actorId,
      capability,
      arguments: args,
    });
  assert.ok("mounted" in (await mount("memory")));
  await assert.rejects(mount("memory"), refused("state"));
  // Nor beside the Memory unit, either way round.
  const withUnit = await s.makeStack([s.own("memory", {})], "Gil");
  await assert.rejects(mount("memory", {}, withUnit), refused("state"));
  assert.match(
    (
      await s.calls.agents.check({
        agent,
        unit: { provider: s.management.actorId, unit: "memory" },
      })
    ).problems
      .map((one) => one.message)
      .join(" "),
    /There is a Memory already/,
  );

  s.script.mountProblems = [{ path: "/owner", message: "No such owner." }];
  const before = s.listed(agent);
  assert.deepEqual(await mount("github", { owner: "x", token: "t" }), {
    problems: [{ path: "/owner", message: "No such owner." }],
  });
  delete s.script.mountProblems;
  const got = await s.calls.agents.get({ agent });
  assert.deepEqual(
    got.mounted?.map((one) => one.capability),
    ["memory"],
  );
  assert.deepEqual(
    (await settingsRead(s.agentChannel(agent))).held.map((one) => one.capability),
    ["memory"],
  );
  // Kept, then put back: the agent was told both times.
  await until(() => s.listed(agent) >= before + 2);

  await assert.rejects(
    s.calls.agents.mount({
      agent,
      provider: s.unitsActor.actorId,
      capability: "memory",
      arguments: {},
    }),
    refused("unknown"),
  );
  await assert.rejects(mount("search"), refused("unknown"));
  await assert.rejects(mount("memory", {}, "act_none"), refused("unknown"));
});

test("a secret argument goes to the provider and nowhere else, and is said as … where it is echoed", async (t) => {
  const s = await setup(t);
  const agent = await s.makeStack([]);
  const token = "tok-5f1c2e";
  const github = { agent, provider: s.agentActor.actorId, capability: "github" };
  const made = await s.calls.agents.mount({ ...github, arguments: { owner: "o", token } });
  assert.ok("mounted" in made);
  assert.deepEqual(s.given.mounted.at(-1)?.arguments, { owner: "o", token });
  const [root] = (await s.calls.agents.get({ agent })).mounted ?? [];
  assert.deepEqual(root?.arguments, { owner: "o" });
  assert.deepEqual((await settingsRead(s.agentChannel(agent))).held, [
    {
      mounted: made.mounted,
      capability: "github",
      arguments: { owner: "o" },
      provider: s.agentActor.actorId,
    },
  ]);
  assert.ok(!readFileSync(join(s.dir, "manager.json"), "utf8").includes(token));
  await s.calls.agents.unmount({ agent, mounted: made.mounted });

  s.script.fail = "mount";
  await assert.rejects(
    s.calls.agents.mount({ ...github, arguments: { owner: "o", token } }),
    (error: Error) => error.message === "GitHub refused the token ….",
  );
  const { entries } = await s.calls.agents.activity({ agent });
  assert.equal(entries[0]?.tool, "agent_mount");
  assert.equal(entries[0]?.outcome, "refused");
  assert.ok(!JSON.stringify(entries).includes(token));
  assert.deepEqual((await s.calls.agents.get({ agent })).mounted, []);
});

test("unmounting goes through the provider: one it has lost goes anyway, and one that can't go stays whole", async (t) => {
  const s = await setup(t);
  const agent = await s.makeStack([]);
  const mount = async () => {
    const made = await s.calls.agents.mount({
      agent,
      provider: s.agentActor.actorId,
      capability: "memory",
      arguments: {},
    });
    assert.ok("mounted" in made);
    return made.mounted;
  };
  const lost = await mount();
  s.mountedOn.get(agent)?.clear();
  await s.calls.agents.unmount({ agent, mounted: lost });
  assert.deepEqual((await s.calls.agents.get({ agent })).mounted, []);

  const kept = await mount();
  s.script.fail = "unmount";
  await assert.rejects(s.calls.agents.unmount({ agent, mounted: kept }), refused("failed"));
  assert.deepEqual(
    (await s.calls.agents.get({ agent })).mounted?.map((one) => one.mounted),
    [kept],
  );
  assert.deepEqual(
    (await settingsRead(s.agentChannel(agent))).held.map((one) => one.capability),
    ["memory"],
  );
  delete s.script.fail;
  await assert.rejects(s.calls.agents.unmount({ agent, mounted: "mnt_none" }), refused("unknown"));

  // Removing the agent takes what was mounted on it off first.
  const held = [...(s.mountedOn.get(agent)?.keys() ?? [])];
  assert.equal(held.length, 1);
  await s.calls.agents.remove({ agent });
  assert.deepEqual(s.given.unmounted.at(-1), { agent, mounted: held[0] });
  assert.equal(s.mountedOn.get(agent)?.size, 0);
});

test("get's tree is the agent's word on each, the list says nothing of it, and the record outlasts a restart", async (t) => {
  const s = await setup(t);
  const agent = await s.makeStack([]);
  const made = await s.calls.agents.mount({
    agent,
    provider: s.agentActor.actorId,
    capability: "memory",
    arguments: {},
  });
  assert.ok("mounted" in made);
  const { agents: listed } = await s.calls.agents.list({});
  assert.deepEqual(listed.find((one) => one.agent === agent)?.status, { state: "running" });
  assert.deepEqual((await s.calls.agents.get({ agent })).status, { state: "running" });

  // With no word from the agent, a root has no state, and nothing is known under it.
  s.script.fail = "agent.status";
  const [unknown] = (await s.calls.agents.get({ agent })).mounted ?? [];
  assert.equal(unknown?.state, undefined);
  assert.deepEqual(unknown?.children, []);
  delete s.script.fail;

  await s.restart(() => {});
  const [root] = (await s.calls.agents.get({ agent })).mounted ?? [];
  assert.equal(root?.mounted, made.mounted);
  assert.equal(root?.state, "mounted");
  const { entries } = await s.calls.agents.activity({ agent });
  assert.deepEqual(
    entries.map(({ tool, caller, outcome }) => ({ tool, caller, outcome })).slice(0, 1),
    [{ tool: "agent_mount", caller: s.callerActor.actorId, outcome: "done" }],
  );
});

test("an agent kept before capabilities were mounted reads as one with none mounted, its units and settings as they were", async (t) => {
  const s = await setup(t);
  const agent = await s.makeStack([s.own("memory", {})]);
  const before = await s.agentChannel(agent).slots.settings.call.get({});
  // As a home made before this version keeps it: no `mounted` on the agent.
  await s.restart((kept) => {
    delete (kept.agents as unknown as Record<string, { mounted?: unknown }>)[agent]?.mounted;
  });
  const read = await s.calls.agents.get({ agent });
  assert.deepEqual(read.mounted, []);
  assert.deepEqual(
    read.units.map((one) => one.unit),
    ["memory"],
  );
  assert.deepEqual(
    read.capabilities?.map((one) => one.id),
    ["memory"],
  );
  assert.deepEqual(await s.agentChannel(agent).slots.settings.call.get({}), before);
  assert.deepEqual((await settingsRead(s.agentChannel(agent))).held, [
    { mounted: "memory", capability: "memory", arguments: {}, provider: s.agentActor.actorId },
  ]);
});

test("control mounted with its unit's answers gives what the unit gives: management's tools at control, gated by them alike, and the skill; its problems are at their fields, and unmounted, all of it goes", async (t) => {
  const s = await delegating(t);
  const agent = await s.makeStack([], "Plain");
  const mount = (args: Record<string, unknown>) =>
    s.calls.agents.mount({
      agent,
      provider: s.agentActor.actorId,
      capability: "control",
      arguments: args as never,
    });
  // Its arguments are its unit's form: more than its own computer reaches is a problem at its
  // field, and nothing is mounted.
  const wrong = await mount({ access: "terminal" });
  assert.ok("problems" in wrong);
  assert.deepEqual(
    wrong.problems.map((one) => one.path),
    ["/access"],
  );
  assert.deepEqual((await s.calls.agents.get({ agent })).mounted, []);
  const made = await mount({ templates: ["helper"] });
  assert.ok("mounted" in made, JSON.stringify(made));
  const got = await s.calls.agents.get({ agent });
  assert.deepEqual(got.mounted?.[0]?.arguments.templates, ["helper"]);
  assert.ok(got.skills.some((one) => one.name === "delegating"));
  assert.ok(
    got.mcp.some((one) => one.slot === "control" && one.connection === s.management.actorId),
  );
  // Its tools are what the same answers give a control unit's holder.
  const names = async (tools: ToolCalls) => (await tools.list({})).tools.map((one) => one.name);
  const { tools: byUnit } = await s.parent({ templates: ["helper"] });
  const mine = await names(await s.exposedTo<ToolCalls>(agent, "control"));
  assert.ok(mine.includes("create_helper"));
  assert.deepEqual(mine, await names(byUnit));
  await s.calls.agents.unmount({ agent, mounted: made.mounted });
  const after = await s.calls.agents.get({ agent });
  assert.ok(!after.skills.some((one) => one.name === "delegating"));
  assert.ok(!after.mcp.some((one) => one.slot === "control"));
});

/** Memory and a repository, as a template of capabilities the app ships. */
const KIT: z.infer<typeof Template2> = {
  id: "kit",
  title: "Kit",
  description: "Memory and a repository.",
  capabilities: [
    { provider: "Agents", capability: "memory", arguments: {} },
    { provider: "Agents", capability: "github", arguments: { owner: "x" } },
  ],
};

test("a template of capabilities is listed, saved without a secret, offered as one capability whose arguments are each one's by its key, and mounted all or none, each it mounts naming it", async (t) => {
  const s = await setup(t, { capabilityTemplates: [KIT] });
  const two = await agents2Caller(s, t);
  assert.deepEqual((await two.templates({})).templates, [{ ...KIT, shipped: true }]);
  // Offered beside the providers' own, as management's: each one's arguments, needing only what
  // the template leaves empty.
  const offered = (await two.capabilities({})).capabilities.find((one) => one.id === "kit");
  assert.deepEqual(offered, {
    id: "kit",
    title: "Kit",
    description: "Memory and a repository.",
    provider: s.management.actorId,
    arguments: {
      type: "object",
      properties: {
        memory: { ...MEMORY.arguments, required: [] },
        github: { ...GITHUB.arguments, required: ["token"] },
      },
      required: ["github"],
      additionalProperties: false,
    },
  });
  // A template never keeps a secret, and one that came with the app stays.
  const leaky = {
    ...KIT,
    id: "leaky",
    capabilities: [
      { provider: "Agents", capability: "github", arguments: { owner: "x", token: "t" } },
    ],
  };
  await assert.rejects(two.saveTemplate(leaky), refused("forbidden"));
  await assert.rejects(two.removeTemplate({ id: "kit" }), refused("forbidden"));

  const agent = await s.makeStack([]);
  const mount = (args: Record<string, unknown>) =>
    two.mount({
      agent,
      provider: s.management.actorId,
      capability: "kit",
      arguments: args as never,
    });
  // A required argument left empty is a problem at its path, and nothing is mounted.
  assert.deepEqual(await mount({}), {
    problems: [{ path: "/github/token", message: "Token must be given." }],
  });
  assert.deepEqual((await two.get({ agent })).mounted, []);
  // Given, each is mounted as the template's own, its secret given to its provider only.
  const made = await mount({ github: { token: "secret-1" } });
  assert.ok("mounted" in made, JSON.stringify(made));
  const listed = async () =>
    (await two.get({ agent })).mounted.map(({ capability, parent, arguments: given }) => ({
      capability,
      parent,
      arguments: given,
    }));
  assert.deepEqual(await listed(), [
    { capability: "kit", parent: undefined, arguments: { memory: {}, github: {} } },
    { capability: "memory", parent: made.mounted, arguments: {} },
    { capability: "github", parent: made.mounted, arguments: { owner: "x" } },
  ]);
  assert.deepEqual(s.given.mounted.at(-1), {
    agent,
    capability: "github",
    arguments: { owner: "x", token: "secret-1" },
  });
  assert.ok(!readFileSync(join(s.dir, "manager.json"), "utf8").includes("secret-1"));
  // agents@1 says the same, without naming the template.
  assert.deepEqual(
    (await s.calls.agents.get({ agent })).mounted?.map((one) => "parent" in one),
    [false, false, false],
  );
  // Unmounted, the template takes each it mounted with it.
  await two.unmount({ agent, mounted: made.mounted });
  assert.deepEqual(await listed(), []);
  // One its provider refuses is a problem at its key, and nothing of the template stays: the one
  // mounted before it is taken off.
  const before = s.given.unmounted.length;
  s.script.mountProblems = [{ path: "/owner", message: "No such owner." }];
  s.script.problemsOf = "github";
  assert.deepEqual(await mount({ github: { token: "t" } }), {
    problems: [{ path: "/github/owner", message: "No such owner." }],
  });
  delete s.script.mountProblems;
  delete s.script.problemsOf;
  assert.deepEqual(await listed(), []);
  assert.deepEqual(
    s.given.unmounted.slice(before).map((one) => one.agent),
    [agent],
  );
  // One saved under a shipped one's id is listed in its place, and removing it brings it back.
  await two.saveTemplate({ ...KIT, title: "My kit" });
  assert.deepEqual((await two.templates({})).templates, [{ ...KIT, title: "My kit" }]);
  await two.removeTemplate({ id: "kit" });
  assert.deepEqual((await two.templates({})).templates, [{ ...KIT, shipped: true }]);
});

test("an agent's control mount on another agent is held to its own control, as a control unit in a template it creates from is: no more than it holds, one level less, and none at its last level", async (t) => {
  const s = await delegating(t);
  /** An agent's mount of control on one it made, through its control: what was made, or why not. */
  const mountBy = async (
    tools: ToolCalls,
    child: string,
    args: Record<string, unknown>,
  ): Promise<{ mounted: string } | { problems: { path?: string }[] }> => {
    const asked = {
      agent: child,
      provider: s.agentActor.actorId,
      capability: "control",
      arguments: args,
    };
    try {
      return JSON.parse((await tools.call({ name: "capability_mount", arguments: asked })).output);
    } catch (error) {
      assert.ok(refused("invalid")(error), String(error));
      return JSON.parse((error as Error).message);
    }
  };
  const paths = (made: { mounted: string } | { problems: { path?: string }[] }) =>
    "problems" in made ? made.problems.map((one) => one.path) : [];
  const kid = { name: "Child", purpose: "Be given control." };
  // At its last level, it gives none.
  const last = await s.parent({ templates: ["helper"] }, undefined, "Last");
  const itsOwn = await s.made(last.tools, "create_helper", kid);
  assert.deepEqual(paths(await mountBy(last.tools, itsOwn, { templates: ["helper"] })), ["/depth"]);
  // Two levels: no more than its own, and not how deep.
  const { tools } = await s.parent({ templates: ["helper"], depth: 2 });
  const child = await s.made(tools, "create_helper", kid);
  assert.deepEqual(paths(await mountBy(tools, child, { templates: ["helper"], agents: "all" })), [
    "/agents",
  ]);
  assert.deepEqual(paths(await mountBy(tools, child, { templates: ["worker"] })), ["/templates"]);
  assert.deepEqual(paths(await mountBy(tools, child, { templates: ["helper"], depth: 2 })), [
    "/depth",
  ]);
  assert.deepEqual((await s.calls.agents.get({ agent: child })).mounted, []);
  // Within it, mounted one level less deep.
  const made = await mountBy(tools, child, { templates: ["helper"] });
  assert.ok("mounted" in made, JSON.stringify(made));
  const [mounted] = (await s.calls.agents.get({ agent: child })).mounted ?? [];
  assert.equal(mounted?.arguments.depth, 1);
  assert.deepEqual(mounted?.arguments.templates, ["helper"]);
  // The person gives what they choose.
  await s.calls.agents.unmount({ agent: child, mounted: made.mounted });
  const byPerson = await s.calls.agents.mount({
    agent: child,
    provider: s.agentActor.actorId,
    capability: "control",
    arguments: { templates: ["helper", "worker"], agents: "all", depth: 3 },
  });
  assert.ok("mounted" in byPerson, JSON.stringify(byPerson));
});

/**
 * A capability provider outside the agent, as the MCP provider and the Computers provider are: a
 * server that may be held many times, and a printer held once. How each mount stands is scripted.
 */
async function outsideProvider(s: Awaited<ReturnType<typeof setup>>, t: test.TestContext) {
  const args = { type: "object" as const, properties: {} };
  const SERVER = {
    id: "server",
    title: "Server",
    description: "A server.",
    arguments: args,
    many: true as const,
  };
  const PRINTER = { id: "printer", title: "Printer", description: "A printer.", arguments: args };
  const actor = s.hub.state.createActor(PERSON, { name: "Outside" });
  const stood = new Map<string, { state: "mounted" | "down" | "failed"; detail?: string }>();
  let count = 0;
  const running = await connect({
    hubUrl: s.hubUrl,
    actorId: actor.actorId,
    credential: actor.credential as string,
    exports: { capabilities: capabilityProvider },
    start(ctx) {
      ctx.exports.capabilities.implement({
        capabilities: () => ({ capabilities: [SERVER, PRINTER] }),
        skill: () => {
          throw new Refused("unknown", "It makes no skills.");
        },
        mount: () => {
          count += 1;
          const mounted = `out_${count}`;
          stood.set(mounted, { state: "down", detail: "Its server is being started." });
          return { mounted };
        },
        status: ({ mounted }) => {
          const now = stood.get(mounted);
          if (!now) throw new Refused("unknown", `It has no ${mounted}.`);
          return now;
        },
        unmount: ({ mounted }) => {
          stood.delete(mounted);
          return {};
        },
      });
    },
  });
  t.after(() => running.close());
  await s.person.slots.grants.call.expose({
    provider: actor.actorId,
    export: "capabilities",
    to: s.management.actorId,
  });
  await until(async () =>
    (await s.calls.agents.capabilities({})).capabilities.some((one) => one.id === "server"),
  );
  return { provider: actor.actorId, stood, running };
}

test("a capability its provider says may be held many times is mounted again, each its own mount; one that may not is held once", async (t) => {
  const s = await setup(t);
  const { provider } = await outsideProvider(s, t);
  const agent = await s.makeStack([]);
  const mount = (capability: string) =>
    s.calls.agents.mount({ agent, provider, capability, arguments: {} });
  const first = await mount("server");
  const second = await mount("server");
  assert.ok("mounted" in first && "mounted" in second);
  assert.notEqual(first.mounted, second.mounted);
  assert.ok("mounted" in (await mount("printer")));
  await assert.rejects(mount("printer"), refused("state"));
  const listed = (await s.calls.agents.capabilities({})).capabilities;
  assert.equal(listed.find((one) => one.id === "server")?.many, true);
  assert.deepEqual(
    (await s.calls.agents.get({ agent })).mounted?.map((one) => one.capability),
    ["server", "server", "printer"],
  );
  // One of the two taken off, the other stays.
  await s.calls.agents.unmount({ agent, mounted: first.mounted });
  const left = (await s.calls.agents.get({ agent })).mounted ?? [];
  assert.deepEqual(
    left.map((one) => one.capability),
    ["server", "printer"],
  );
  assert.equal(left[0]?.mounted, second.mounted);
});

test("get says how each mount an outside provider made stands, as it says it: down with why, then mounted; one it no longer has is failed, and with it away, down", async (t) => {
  const s = await setup(t);
  const outside = await outsideProvider(s, t);
  const agent = await s.makeStack([]);
  const made = await s.calls.agents.mount({
    agent,
    provider: outside.provider,
    capability: "server",
    arguments: {},
  });
  assert.ok("mounted" in made);
  const stood = async () => {
    const [one] = (await s.calls.agents.get({ agent })).mounted ?? [];
    return { state: one?.state, detail: one?.detail };
  };
  assert.deepEqual(await stood(), { state: "down", detail: "Its server is being started." });
  outside.stood.set("out_1", { state: "mounted" });
  assert.deepEqual(await stood(), { state: "mounted", detail: undefined });
  // The same on agents@2.
  const two = await agents2Caller(s, t);
  assert.equal((await two.get({ agent })).mounted[0]?.state, "mounted");
  // It no longer has it: failed.
  outside.stood.delete("out_1");
  assert.deepEqual(await stood(), { state: "failed", detail: "Its provider no longer has it." });
  // Away: down.
  outside.running.close();
  await until(async () => (await stood()).detail === "Its provider can't be reached now.");
  assert.equal((await stood()).state, "down");
});

test("control is mounted with no arguments, as before it took any: no templates to create from, and the tools it always gave", async (t) => {
  const s = await delegating(t);
  const agent = await s.makeStack([], "Plain");
  // Its arguments say templates may be left out; the unit's own form still asks for them.
  const listed = (await s.calls.agents.capabilities({})).capabilities.find(
    (one) => one.id === "control",
  );
  assert.equal((listed?.arguments.required as string[] | undefined)?.includes("templates"), false);
  const unit = (await s.calls.agents.units({})).units.find(
    (one) => one.provider === s.management.actorId && one.id === "control",
  );
  assert.equal(unit?.form.find((field) => field.id === "templates")?.required, true);
  const made = await s.calls.agents.mount({
    agent,
    provider: s.agentActor.actorId,
    capability: "control",
    arguments: {},
  });
  assert.ok("mounted" in made, JSON.stringify(made));
  // With no templates, it creates from none; it mounts through control's own tools, as it always
  // could.
  const tools = (await (await s.exposedTo<ToolCalls>(agent, "control")).list({})).tools;
  assert.ok(!tools.some((one) => one.name.startsWith("create_")), JSON.stringify(tools));
  assert.ok(tools.some((one) => one.name === "capability_mount"));
});

test("control kept mounted with no arguments, as 0.0.39 left it, is still held after a restart, reaching management's tools: what was mounted is never settled again", async (t) => {
  const s = await setup(t);
  const agent = await s.makeStack([]);
  // As 0.0.39 kept it: mounted through management with no arguments, nothing wired for it.
  await s.restart((kept) => {
    (kept as unknown as { agents: Record<string, { mounted: object[] }> }).agents[
      agent
    ]?.mounted.push({
      mounted: "mnt_0039",
      provider: s.agentActor.actorId,
      providerMounted: "control",
      capability: "control",
      title: "Control",
      arguments: {},
      by: s.callerActor.actorId,
    });
  });
  // Held: its settings name it, and what it can mount, management lists it, and it reaches
  // management's tools at control, which answer it. The list that says what it can mount comes
  // once management has read what is on offer.
  let roots: Root[] = [];
  await until(async () => {
    roots = (await settingsRead(s.agentChannel(agent))).mounted;
    return roots.some((one) => one.capability === "offered");
  });
  assert.deepEqual(
    roots.filter((one) => one.capability === "control"),
    [{ mounted: "mnt_0039", capability: "control", arguments: {}, provider: s.agentActor.actorId }],
  );
  assert.ok(roots.some((one) => one.capability === "offered"));
  assert.deepEqual(
    (await s.calls.agents.get({ agent })).mounted?.map((one) => [one.mounted, one.arguments]),
    [["mnt_0039", {}]],
  );
  const reached = async () =>
    (await s.bindingsOf(agent)).some(
      (b) => b.consumer === agent && b.slot === "control" && b.provider === s.management.actorId,
    );
  await until(reached);
  const tools = await s.exposedTo<ToolCalls>(agent, "control");
  assert.ok((await tools.list({})).tools.some((one) => one.name === "capability_mount"));
  // And it can be taken off as any mount is, with management's tools.
  await s.calls.agents.unmount({ agent, mounted: "mnt_0039" });
  assert.deepEqual((await s.calls.agents.get({ agent })).mounted, []);
  assert.equal(await reached(), false);
});
