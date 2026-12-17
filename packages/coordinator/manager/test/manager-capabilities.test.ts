// What units build: the capability a unit builds and the person's slots to it, and the skills
// units give, kept up to date with their providers.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { PERSON } from "@agentorg/hub";
import { SKILL_SHIPPED, skillFile } from "../src/control.ts";
import {
  delegating,
  refused,
  SKILL,
  settingsRead,
  setup,
  UNITS,
  until,
  WORK,
} from "./manager-kit.ts";

test("what a unit says its instance is in today's words is kept, as if applied today; what doesn't fit is left, said once", async (t) => {
  const s = await setup(t);
  const { agent } = await s.calls.agents.create({
    stack: { base: s.base, units: [s.unit("desk", { lamp: true })] },
    name: "Holder",
  });
  const held = async () => {
    const got = await s.calls.agents.get({ agent });
    const [{ person: _, ...one }] = got.capabilities as [
      NonNullable<typeof got.capabilities>[number],
    ];
    return { values: got.units.find((unit) => unit.unit === "desk")?.values, ...one };
  };
  // As made under older words: today it has no lamp, and its place reads otherwise.
  const where = [{ label: "Where", value: "By the door", note: "Moved here" }];
  s.script.now = { values: { lamp: false }, rows: { where } };
  const now = await held();
  assert.deepEqual(now.values, { lamp: false });
  assert.deepEqual(now.surfaces, [{ surface: "top", protocol: "stand-in@1" }]);
  assert.deepEqual(
    now.views.map((view) => [view.id, view.fixed]),
    [
      ["where", where],
      ["about", undefined],
      ["status", undefined],
    ],
  );
  // Kept: the records have it after a restart, with nothing said again.
  s.script.now = undefined;
  await s.restart(() => {});
  assert.deepEqual(await held(), now);

  // One that doesn't fit today's form, or gives rows for no view of its, is left and said once.
  const misfits: { values: Record<string, unknown>; rows: Record<string, object[]> }[] = [
    { values: { lamp: "bright" }, rows: { where } },
    { values: { lamp: true }, rows: { where, glow: where } },
  ];
  for (const misfit of misfits) {
    s.script.now = misfit;
    await held();
    assert.deepEqual(await held(), now);
  }
  const left = s.warned.filter(({ line }) => line.includes("which doesn't fit"));
  assert.equal(left.length, 2);
});

test("an agent holds the capability its unit builds, and the person reaches it by slots of their own", async (t) => {
  const s = await setup(t);
  const { agent } = await s.calls.agents.create({
    stack: { base: s.base, units: [s.unit("desk", { lamp: true })] },
    name: "Holder",
  });
  const got = await s.calls.agents.get({ agent });
  const capabilities = got.capabilities ?? [];
  assert.equal(capabilities.length, 1);
  const [{ person, ...held }] = capabilities as [(typeof capabilities)[number]];
  assert.ok(person);
  // What it is, from what the unit says it gives and what was filled in: the views in the
  // order given, the one with neither an operation nor a surface with the rows fixed then.
  assert.deepEqual(held, {
    id: "desk",
    title: "Desk",
    from: got.units.find((unit) => unit.unit === "desk")?.instance,
    slots: ["desk"],
    surfaces: [
      { surface: "top", protocol: "stand-in@1" },
      { surface: "lamp", protocol: "stand-in@1" },
    ],
    views: [
      {
        id: "where",
        place: "column",
        kind: "facts",
        fixed: [{ label: "Where", value: "By the window", note: "Where it stands" }],
      },
      {
        id: "about",
        place: "column",
        kind: "facts",
        operation: "about",
        slot: "desk",
        rows: ["Wood"],
      },
      {
        id: "status",
        place: "frame",
        kind: "status",
        when: "reachable",
        operation: "status",
        slot: "desk",
      },
      { id: "glow", place: "column", kind: "meters", surface: "lamp" },
    ],
  });
  // The person's own slots: one bound to the capability itself, which answers how it stands,
  // and one to each of its operations, which the agent has under its own slot.
  const itself = await s.personSlot<{
    state(input: object): Promise<{ state: string; surfaces: { surface: string }[] }>;
  }>(person.capability);
  assert.deepEqual(await itself.state({}), {
    state: "connected",
    surfaces: [{ surface: "top", protocol: "stand-in@1", operate: true }],
  });
  const bound = async (to: string) =>
    (await s.bindingsOf(to)).map((b) => `${b.slot} ${b.provider} ${b.export}`);
  const [operations] = (await s.bindingsOf(agent)).filter((b) => b.slot === "desk");
  assert.ok(operations);
  assert.ok(
    (await bound(PERSON)).includes(`${person.operations.desk} ${operations.provider} tools`),
  );
  assert.deepEqual(Object.keys(person.operations), ["desk"]);

  // An agent built from units that build none holds none.
  const { agent: plain } = await s.calls.agents.create({
    stack: { base: s.base, units: [s.unit("files", { folder: "/a" })] },
    name: "Plain",
  });
  assert.deepEqual((await s.calls.agents.get({ agent: plain })).capabilities, []);

  // Removing the unit takes the capability, and the person's slots to it.
  await s.calls.agents.removeUnit({ agent, instance: held.from as string });
  assert.deepEqual((await s.calls.agents.get({ agent })).capabilities, []);
  const left = (await s.bindingsOf(PERSON)).map((b) => b.slot);
  assert.equal(left.includes(person.capability), false);
  assert.equal(left.includes(person.operations.desk as string), false);
});

test("a unit that doesn't build the capability, or give the rows, it said it would is undone", async (t) => {
  const s = await setup(t);
  const before = await s.openActors();
  const slots = async () => (await s.bindingsOf(PERSON)).map((b) => b.slot).sort();
  const had = await slots();
  const create = () =>
    s.calls.agents.create({ stack: { base: s.base, units: [s.unit("desk")] }, name: "Holder" });
  const saying = (message: string) => (error: unknown) =>
    refused("failed")(error) && (error as Error).message === message;
  s.script.noCapability = true;
  await assert.rejects(create(), saying("Desk didn't build the Desk it said it would."));
  s.script.noCapability = false;
  // One made only of plugins: management builds none of those from a provider yet.
  s.script.noActor = true;
  await assert.rejects(create(), saying("Desk built the Desk with no Actor to reach it by."));
  s.script.noActor = false;
  // Nor its plugins beside an Actor: none would be given, so none is taken.
  s.script.withPlugins = true;
  await assert.rejects(
    create(),
    saying("Desk built the Desk with plugins, given by no provider yet."),
  );
  s.script.withPlugins = false;
  // No rows for the view whose rows are fixed; then rows for a view that has an operation.
  s.script.rows = {};
  await assert.rejects(create(), saying('Desk gave no rows for its view "where".'));
  s.script.rows = {
    where: [{ label: "Where", value: "By the window" }],
    about: [{ label: "Wood", value: "Oak" }],
  };
  await assert.rejects(
    create(),
    saying('Desk gave rows for "about", which is not a view of its whose rows are fixed.'),
  );
  // Each time everything made is gone: the connection, the capability's Actor, the person's slots.
  assert.deepEqual([...(await s.openActors()).keys()].sort(), [...before.keys()].sort());
  assert.deepEqual(await slots(), had);
});

test("an agent holds one of a capability: a second is a problem before anything runs", async (t) => {
  const s = await setup(t);
  const twice = await s.calls.agents.check({
    stack: { base: s.base, units: [s.unit("desk"), s.unit("desk")] },
  });
  // A capability is held once by itself, without `once`.
  const doubled = await s.calls.agents.check({
    stack: { base: s.base, units: [s.unit("askew"), s.unit("askew")] },
  });
  assert.ok(doubled.problems.some((one) => one.message === "There is a Askew already."));
  // Held once by its capability and by `once`: told once.
  assert.equal(
    twice.problems.filter((one) => one.message === "There is a Desk already.").length,
    1,
  );
  const { agent } = await s.calls.agents.create({
    stack: { base: s.base, units: [s.unit("desk")] },
    name: "Holder",
  });
  const more = await s.calls.agents.check({ agent, unit: s.unit("desk") });
  assert.ok(more.problems.some((one) => one.message === "There is a Desk already."));
  await assert.rejects(s.calls.agents.addUnit({ agent, unit: s.unit("desk") }), refused("invalid"));
  assert.equal(s.given.applied.filter((one) => one.unit === "desk").length, 1, "applied once");
  // An agent whose record holds no capability, as one made before its unit built one: `once`
  // still refuses a second.
  const { agent: older } = await s.calls.agents.create({
    stack: { base: s.base, units: [s.unit("desk")] },
    name: "Older",
  });
  await s.restart((kept) => {
    const agents = kept.agents as unknown as Record<string, { capabilities: unknown[] }>;
    (agents[older] as { capabilities: unknown[] }).capabilities = [];
  });
  const again = await s.calls.agents.check({ agent: older, unit: s.unit("desk") });
  assert.equal(
    again.problems.filter((one) => one.message === "There is a Desk already.").length,
    1,
  );
});

test("a unit a stack holds once is a problem the second time, in a new stack and on a living agent", async (t) => {
  const s = await setup(t);
  const said = (problems: { message: string; unit?: number }[]) =>
    problems.filter((one) => one.message === "There is a Badge already.");
  const twice = await s.calls.agents.check({
    stack: { base: s.base, units: [s.unit("badge"), s.unit("machine"), s.unit("badge")] },
  });
  assert.deepEqual(
    said(twice.problems).map((one) => one.unit),
    [2],
    "the second is the problem",
  );
  // A unit that doesn't say so may be there twice, as before.
  const plain = await s.calls.agents.check({
    stack: { base: s.base, units: [s.unit("machine"), s.unit("machine")] },
  });
  assert.deepEqual(plain.problems, []);
  await assert.rejects(
    s.calls.agents.create({
      stack: { base: s.base, units: [s.unit("badge"), s.unit("badge")] },
      name: "Two badges",
    }),
    refused("invalid"),
  );
  const { agent } = await s.calls.agents.create({
    stack: { base: s.base, units: [s.unit("badge")] },
    name: "One badge",
  });
  assert.equal(
    said((await s.calls.agents.check({ agent, unit: s.unit("badge") })).problems).length,
    1,
  );
  await assert.rejects(
    s.calls.agents.addUnit({ agent, unit: s.unit("badge") }),
    refused("invalid"),
  );
  assert.equal(s.given.applied.filter((one) => one.unit === "badge").length, 1, "applied once");
});

test("a unit that can't go keeps the person's slots to what it built; one whose provider won't undo it leaves no Actor", async (t) => {
  const s = await setup(t);
  const { agent } = await s.calls.agents.create({
    stack: { base: s.base, units: [s.unit("desk")] },
    name: "Holder",
  });
  const [held] = (await s.calls.agents.get({ agent })).capabilities ?? [];
  assert.ok(held?.person);
  const slots = async () => (await s.bindingsOf(PERSON)).map((b) => b.slot);
  s.script.fail = "unit.remove";
  await assert.rejects(s.calls.agents.removeUnit({ agent, instance: held.from as string }));
  // It stays whole: the agent holds it, and the person still reaches it.
  assert.deepEqual((await s.calls.agents.get({ agent })).capabilities, [held]);
  const there = await slots();
  assert.ok(there.includes(held.person.capability));
  assert.ok(there.includes(held.person.operations.desk as string));
  delete s.script.fail;
  await s.calls.agents.removeUnit({ agent, instance: held.from as string });
  assert.equal((await slots()).includes(held.person.capability), false);

  // A creation undone while the provider refuses to remove what it made: management closes the
  // Actors itself, the capability's with the connection's.
  const before = [...(await s.openActors()).keys()].sort();
  s.script.rows = {};
  s.script.fail = "unit.remove";
  await assert.rejects(
    s.calls.agents.create({ stack: { base: s.base, units: [s.unit("desk")] }, name: "Undone" }),
    refused("failed"),
  );
  assert.deepEqual([...(await s.openActors()).keys()].sort(), before);
});

test("a view that shows a surface, or is at a slot, its unit doesn't give is a problem before anything runs", async (t) => {
  const s = await setup(t);
  const { problems } = await s.calls.agents.check({
    stack: { base: s.base, units: [s.unit("askew")] },
  });
  assert.deepEqual(
    problems.map((one) => one.message),
    [
      "Askew's view \"glow\" shows a surface it doesn't give: lamp.",
      "Askew's view \"about\" is at a slot it doesn't give: elsewhere.",
    ],
  );
  await assert.rejects(
    s.calls.agents.create({ stack: { base: s.base, units: [s.unit("askew")] }, name: "No" }),
    refused("invalid"),
  );
  assert.equal(s.given.applied.length, 0);
});

test("removing a unit takes off only the person's slots that are still its own", async (t) => {
  const s = await setup(t);
  const { agent } = await s.calls.agents.create({
    stack: { base: s.base, units: [s.unit("desk")] },
    name: "Holder",
  });
  const { agent: other } = await s.calls.agents.create({
    stack: { base: s.base, units: [s.unit("files", { folder: "/a" })] },
    name: "Other",
  });
  const [held] = (await s.calls.agents.get({ agent })).capabilities ?? [];
  assert.ok(held?.person);
  // The Hub dropped the person's slot, and its name has since been given to another export.
  const [files] = (await s.bindingsOf(other)).filter((b) => b.slot === "files");
  assert.ok(files);
  await s.person.slots.grants.call.unexpose({ to: PERSON, slot: held.person.capability });
  await s.person.slots.grants.call.expose({
    provider: files.provider,
    export: "tools",
    to: PERSON,
    as: held.person.capability,
  });
  await s.calls.agents.removeUnit({ agent, instance: held.from as string });
  const { capability } = held.person;
  const left = (await s.bindingsOf(PERSON)).filter((b) => b.slot === capability);
  assert.deepEqual(
    left.map((b) => b.provider),
    [files.provider],
    "the other export keeps the name",
  );
});

test("the person's slots to what an agent holds are made again when the Hub has dropped one, and one with no Actor is passed over", async (t) => {
  const s = await setup(t);
  const { agent } = await s.calls.agents.create({
    stack: { base: s.base, units: [s.unit("desk")] },
    name: "Holder",
  });
  const [held] = (await s.calls.agents.get({ agent })).capabilities ?? [];
  assert.ok(held?.person);
  await s.person.slots.grants.call.unexpose({ to: PERSON, slot: held.person.capability });
  await s.person.slots.grants.call.unexpose({
    to: PERSON,
    slot: held.person.operations.desk as string,
  });
  // Management looks at what agents hold when it comes back, as it does for their chats. Ahead
  // of the desk it finds one made only of plugins, as the desk's unit would keep one it built
  // beside it: with no Actor, there is nothing of it to reach.
  const inside = {
    id: "memory",
    title: "Memory",
    from: held.from,
    slots: [],
    surfaces: [],
    views: [],
    plugins: [{ name: "memory", settings: { keep: true } }, { name: "tidy" }],
  };
  await s.restart((kept) => {
    const agents = kept.agents as unknown as Record<string, { capabilities: object[] }>;
    agents[agent]?.capabilities.unshift(inside);
  });
  const again = async () => {
    const [, now] = (await s.calls.agents.get({ agent })).capabilities ?? [];
    const there = (await s.bindingsOf(PERSON)).map((b) => b.slot);
    return now?.person &&
      there.includes(now.person.capability) &&
      there.includes(now.person.operations.desk as string)
      ? now
      : undefined;
  };
  let now = await again();
  for (let waited = 0; !now && waited < 15_000; waited += 20) {
    await new Promise((resolve) => setTimeout(resolve, 20));
    now = await again();
  }
  assert.ok(now, "both slots are the person's again");
  const itself = await s.personSlot<{ state(input: object): Promise<{ state: string }> }>(
    now?.person?.capability as string,
  );
  assert.equal((await itself.state({})).state, "connected");
  // It is listed with its plugins and no slots of the person's, and goes with its unit, with no
  // Actor to close and nothing of the person's to take off.
  assert.deepEqual((await s.calls.agents.get({ agent })).capabilities, [inside, now]);
  await s.calls.agents.removeUnit({ agent, instance: held.from as string });
  assert.deepEqual((await s.calls.agents.get({ agent })).capabilities, []);
});

test("an agent whose creatable gives it a capability holds it with no unit, the person reaching the agent's own exports", async (t) => {
  const s = await setup(t);
  const { agent } = await s.calls.agents.create({
    stack: { base: { ...s.base, creatable: "working" }, units: [] },
    name: "Worker",
  });
  const [held] = (await s.calls.agents.get({ agent })).capabilities ?? [];
  assert.ok(held?.person);
  assert.deepEqual(
    { id: held.id, title: held.title, from: held.from, slots: held.slots, views: held.views },
    { id: "work", title: "Activity", from: undefined, slots: [], views: WORK.views },
  );
  const bound = async () =>
    (await s.bindingsOf(PERSON)).map((b) => `${b.slot} ${b.provider} ${b.export}`);
  assert.ok((await bound()).includes(`${held.person.capability} ${agent} capability`));
  assert.ok((await bound()).includes(`${held.person.operations.work} ${agent} tools`));
  // An agent of it made before its creatable gave one holds it once it is reached again: once.
  await s.restart((kept) => {
    const agents = kept.agents as unknown as Record<string, { capabilities: unknown[] }>;
    (agents[agent] as { capabilities: unknown[] }).capabilities = [];
  });
  let again: NonNullable<Awaited<ReturnType<typeof s.calls.agents.get>>["capabilities"]> = [];
  for (let i = 0; i < 300 && again.length === 0; i++) {
    again = (await s.calls.agents.get({ agent })).capabilities ?? [];
    if (again.length === 0) await new Promise((later) => setTimeout(later, 20));
  }
  // Every pass a restart makes has had its turn.
  await new Promise((later) => setTimeout(later, 200));
  again = (await s.calls.agents.get({ agent })).capabilities ?? [];
  assert.deepEqual(
    again.map((one) => [one.id, one.from]),
    [["work", undefined]],
  );
  const [now] = again;
  assert.ok((await bound()).includes(`${now?.person?.capability} ${agent} capability`));
  assert.ok((await bound()).includes(`${now?.person?.operations.work} ${agent} tools`));
});

test("the Memory unit builds a capability made of the memory plugin, with no Actor: the agent's settings say it, and the unit is on offer", async (t) => {
  const s = await setup(t);
  const actors = await s.openActors();
  const reached = async () =>
    (await s.bindingsOf(PERSON)).map((b) => `${b.provider} ${b.export}`).sort();
  const before = await reached();
  const memory = s.own("memory", {});
  const agent = await s.makeStack([memory], "Keeper");
  const other = await s.makeStack([], "Other");
  const [one, another] = [s.agentChannel(agent), s.agentChannel(other)];
  await until(() => one.slots.settings.bound && another.slots.settings.bound);
  await new Promise((resolve) => setTimeout(resolve, 200));
  const plugins = async (channel = one) => (await settingsRead(channel)).held;
  const held = [
    { mounted: "memory", capability: "memory", arguments: {}, provider: s.agentActor.actorId },
  ];
  // Its executor holds the plugin, by its name, as its own; another agent holds none.
  assert.deepEqual(await plugins(), held);
  assert.deepEqual(await plugins(another), []);
  // No Actor was made for it, and the person reaches nothing new but the two agents' chats.
  assert.deepEqual(await s.openActors(), [...actors, agent, other].sort());
  assert.deepEqual(await reached(), [...before, `${agent} chat`, `${other} chat`].sort());
  // Its unit is in the stack, to be taken off again, and what it built is listed as held: with
  // its plugin, and no slots of the person's.
  const read = await s.calls.agents.get({ agent });
  assert.deepEqual(
    read.units.map((one) => [one.provider, one.unit, one.title, one.values, one.status.state]),
    [[s.management.actorId, "memory", "Memory", {}, "connected"]],
  );
  const built = {
    id: "memory",
    title: "Memory",
    from: read.units[0]?.instance,
    slots: [],
    surfaces: [],
    views: [],
    plugins: [{ name: "memory" }],
  };
  assert.deepEqual(read.capabilities, [built]);
  // Kept on the agent as it is listed: it has no Actor to keep.
  const kept = () =>
    JSON.parse(readFileSync(join(s.dir, "manager.json"), "utf8")).agents[agent].capabilities;
  assert.deepEqual(kept(), [built]);
  // The unit is on offer, for a person to add to an agent once, with nothing to fill in.
  const offered = (await s.calls.agents.units({})).units.find((one) => one.id === "memory");
  assert.deepEqual(
    [offered?.provider, offered?.title, offered?.once, offered?.form],
    [s.management.actorId, "Memory", true, []],
  );

  // Taken off, the agent is told and holds no plugin; added to it living, it is told again.
  const toOther = s.listed(other);
  await s.calls.agents.removeUnit({ agent, instance: built.from as string });
  assert.deepEqual(await plugins(), []);
  assert.deepEqual(kept(), []);
  const taken = await s.calls.agents.get({ agent });
  assert.deepEqual([taken.units, taken.capabilities], [[], []]);
  await s.calls.agents.addUnit({ agent, unit: memory } as never);
  assert.deepEqual(await plugins(), held);
  assert.equal(s.listed(other), toOther);
  // A template names it, as it names any unit, by its provider's name.
  await s.calls.agents.saveTemplate({
    id: "keeper",
    title: "Keeper",
    description: "",
    base: { provider: "Agents", creatable: "plain" },
    units: [{ provider: "Management", unit: "memory" }],
  });
  const { agent: templated } = await s.calls.agents.create({ template: "keeper", name: "Made" });
  const third = s.agentChannel(templated);
  await until(() => third.slots.settings.bound);
  assert.deepEqual(await plugins(third), held);

  // Management started again answers it from its records, and reaches for no Actor of it.
  await s.restart(() => {});
  // Every pass a restart makes has had its turn.
  await new Promise((later) => setTimeout(later, 200));
  assert.deepEqual(await plugins(), held);
  assert.deepEqual(
    s.warned.filter(({ line }) => line.startsWith("Reaching what an agent holds")),
    [],
  );
  // It goes with its agent.
  await s.calls.agents.remove({ agent });
  assert.deepEqual(
    (await s.calls.agents.list({})).agents.map((one) => one.agent).sort(),
    [other, templated].sort(),
  );
});

test("a capability naming a plugin the agent already holds, or taking it past 64 plugins, is a problem before anything runs", async (t) => {
  const s = await setup(t);
  const memory = s.own("memory", {});
  const problems = async (input: object) => (await s.calls.agents.check(input as never)).problems;
  // A second Memory is a second of its capability, told once.
  assert.deepEqual(await problems({ stack: { base: s.base, units: [memory, memory] } }), [
    { message: "There is a Memory already.", unit: 1 },
  ]);
  const agent = await s.makeStack([memory], "Keeper");
  const adding = () => s.calls.agents.addUnit({ agent, unit: memory } as never);
  assert.deepEqual(await problems({ agent, unit: memory }), [
    { message: "There is a Memory already." },
  ]);

  type Held = { id: string; title: string; plugins: { name: string }[] };
  type Kept = { units: object[]; capabilities: Held[] };
  /** The agent holding what `change` makes of what it holds, from units other than Memory. */
  const holding = (change: (held: Held[]) => Held[]) =>
    s.restart((kept) => {
      const record = (kept.agents as unknown as Record<string, Kept>)[agent];
      if (!record) return;
      record.units = [];
      record.capabilities = change(record.capabilities);
    });
  // The plugin held by another capability: refused by its name.
  await holding((held) => held.map((one) => ({ ...one, id: "notes", title: "Notes" })));
  assert.deepEqual(await problems({ agent, unit: memory }), [
    { message: "The agent already holds the plugin memory." },
  ]);
  await assert.rejects(adding(), refused("invalid"));

  // At 64 plugins an agent takes no more; with one fewer it takes this one.
  const full = (plugins: number) =>
    Array.from({ length: 4 }, (_, n) => ({
      id: `held-${n}`,
      title: `Held ${n}`,
      slots: [],
      surfaces: [],
      views: [],
      plugins: Array.from({ length: n === 0 ? plugins - 48 : 16 }, (_, i) => ({
        name: `part-${n}-${i}`,
      })),
    }));
  const channel = s.agentChannel(agent);
  // The unit catalog can be ready before management has sent the new settings.
  // Observe the mount notification for this restart before reading the simulated executor.
  const restore = async (count: number) => {
    const sent = s.listed(agent);
    await holding(() => full(count));
    await until(() => s.listed(agent) > sent);
  };
  await restore(64);
  assert.equal((await settingsRead(channel)).held.length, 64);
  assert.deepEqual(await problems({ agent, unit: memory }), [
    { message: "An agent holds at most 64 plugins." },
  ]);
  await assert.rejects(adding(), refused("invalid"));
  await restore(63);
  await adding();
  const now = (await settingsRead(channel)).held;
  assert.equal(now.length, 64);
  assert.deepEqual(now.at(-1), {
    mounted: "memory",
    capability: "memory",
    arguments: {},
    provider: s.agentActor.actorId,
  });
});

test("taking the Memory unit off an agent leaves its control unit's slot and its reach to the agents it made", async (t) => {
  const s = await delegating(t);
  const { agent, tools } = await s.parent({ templates: ["helper"] });
  const child = await s.made(tools, "create_helper", { name: "Kid", purpose: "P." });
  const { instance } = await s.calls.agents.addUnit({ agent, unit: s.own("memory", {}) } as never);
  const reach = async () =>
    (await s.bindingsOf(agent))
      .filter((b) => b.consumer === agent)
      .map((b) => `${b.slot} ${b.provider}`)
      .sort();
  const before = await reach();
  assert.ok(before.includes(`control ${s.management.actorId}`));
  assert.ok(before.includes(`chat_${child} ${child}`));
  await s.calls.agents.removeUnit({ agent, instance });
  assert.deepEqual(await reach(), before);
  assert.deepEqual(
    (await s.calls.agents.get({ agent })).units.map((one) => one.unit),
    ["control"],
  );
});

/** A unit's skill "notes" as management keeps it, and a wait until it says `text`. */
const notesOf = (s: Awaited<ReturnType<typeof setup>>) => {
  const notes = async () => (await s.calls.skills.get({ name: "notes" })).text;
  const becomes = async (text: RegExp, why: string) => {
    for (let i = 0; !text.test(await notes()); i++) {
      assert.ok(i < 300, `${why}: ${await notes()}`);
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  };
  /** Wait until management logs `line`, as many times as `times`. */
  const logs = (line: string, times = 1) =>
    until(() => s.logged.filter((one) => one === line).length >= times);
  return { notes, becomes, logs };
};

test("a skill a unit gave is brought up to date with its provider while it is as copied", async (t) => {
  const s = await setup(t);
  const { notes, becomes, logs } = notesOf(s);
  await s.makeStack([s.unit("files", { folder: "/work" })]);
  assert.match(await notes(), /Use it well\./);
  // Its provider serves new text: management, started again, brings the copy here up to date.
  s.script.skillText = "Use it better.";
  await s.restart(() => {});
  await becomes(/Use it better\./, "the new text never came");
  // Changed here on disk, it is left as it is, and that is logged once at each start.
  const left = "The skill notes isn't as it was copied here, so it is left as it is.";
  writeFileSync(join(s.dir, "skills", "notes", "SKILL.md"), SKILL("notes", "Edited here."));
  s.script.skillText = "Use it best.";
  await s.restart(() => {});
  await logs(left);
  await s.restart(() => {});
  await logs(left, 2);
  assert.match(await notes(), /Edited here\./);
  // Replaced by the person, even with what was copied, it is theirs, and never brought up to date.
  await s.calls.skills.add({
    files: { "SKILL.md": SKILL("notes", "Use it better."), "more/guide.md": "A guide." },
  });
  assert.equal(
    JSON.parse(readFileSync(join(s.dir, "manager.json"), "utf8")).copies.notes,
    undefined,
    "no unit's copy any more",
  );
  await s.restart(() => {});
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.match(await notes(), /Use it better\./);
  assert.equal(s.logged.filter((one) => one === left).length, 2);
});

test("a file a unit's skill gives later is added to the copy here, as a skill's ALWAYS.md is", async (t) => {
  const s = await setup(t);
  await s.makeStack([s.unit("files", { folder: "/work" })]);
  const folder = join(s.dir, "skills", "notes");
  assert.deepEqual(readdirSync(folder).sort(), ["SKILL.md", "more"]);
  // Its unit now gives one more file of that skill: management, started again, copies it here.
  const files = (UNITS[0] as unknown as { gives: { skills: { files: string[] }[] } }).gives
    .skills[0]?.files as string[];
  files.push("ALWAYS.md");
  t.after(() => void files.pop());
  await s.restart(() => {});
  await until(() => existsSync(join(folder, "ALWAYS.md")));
  assert.equal(readFileSync(join(folder, "ALWAYS.md"), "utf8"), "A guide.");
  assert.match((await s.calls.skills.get({ name: "notes" })).text, /Use it well\./);
  // Kept as the copy it now is: the next start finds it as copied, so it is never left as edited.
  const copied = () =>
    JSON.parse(readFileSync(join(s.dir, "manager.json"), "utf8")).copies.notes?.files ?? {};
  await until(() => "ALWAYS.md" in copied());
  await s.restart(() => {});
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.ok(!s.logged.some((one) => one.includes("isn't as it was copied here")));
  assert.ok("ALWAYS.md" in copied());
});

test("a skill in a home from before copies were kept is brought up to date only when its text is one its provider shipped", async (t) => {
  const s = await setup(t);
  const { notes, becomes, logs } = notesOf(s);
  await s.makeStack([s.unit("files", { folder: "/work" })]);
  const sha = (text: string) => createHash("sha256").update(text).digest("hex");
  const withoutCopies = (kept: Record<string, unknown>) => {
    delete kept.copies;
  };
  // Its text isn't one the provider shipped: it may be an edit, and is left.
  s.script.skillText = "Use it better.";
  await s.restart(withoutCopies);
  await logs("The skill notes isn't the text its unit gives, so it is left as it is.");
  assert.match(await notes(), /Use it well\./);
  // Still to be taken, at a later start, once the provider says it shipped that text: it is taken
  // as a copy, and brought up to date.
  s.script.shipped = [sha(SKILL("notes"))];
  await s.restart(() => {});
  await becomes(/Use it better\./, "it was never brought up to date");
});

test("the delegating skill's text is among the texts it says it shipped", () => {
  const now = createHash("sha256")
    .update(skillFile("SKILL.md") ?? "")
    .digest("hex");
  assert.ok(
    SKILL_SHIPPED.includes(now),
    `append ${now} to SKILL_SHIPPED in packages/coordinator/manager/src/control.ts, and keep the others`,
  );
});
