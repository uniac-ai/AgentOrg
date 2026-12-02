// Units, connections and skills: what is on offer, a stack checked, units added to and taken off a
// living agent, records from other versions, and secrets passed through.
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { Refused } from "@agentorg/sdk";
import { refused, SKILL, settingsRead, setup, until } from "./manager-kit.ts";

test("one MCP unit stands for a connection there is or any kind on offer", async (t) => {
  const s = await setup(t);
  const mcp = (await s.calls.agents.units({})).units.find((one) => one.id === "mcp");
  const fields = Object.fromEntries((mcp?.form ?? []).map((field) => [field.id, field]));
  assert.deepEqual(
    fields.how?.options?.map((one) => one.value),
    ["connection", "stand-in", "url"],
  );
  assert.deepEqual(fields.connection?.visible, { field: "how", in: ["connection"] });
  assert.deepEqual(fields.url?.visible, { field: "how", in: ["stand-in", "url"] });
  // Shared by two kinds that say different things, it's closed to agents.
  assert.equal(fields.url?.authority, undefined);
  assert.equal(fields.token?.value, "secret");
  assert.deepEqual(Object.keys(fields), ["how", "connection", "url", "token", "public", "slot"]);

  const connection = await s.picked();
  const check = async (values: object) =>
    (
      await s.calls.agents.check({
        stack: { base: s.base, units: [s.own("mcp", values)] },
      } as never)
    ).problems.map((one) => one.field);
  assert.deepEqual(await check({ slot: "x" }), ["how"]);
  assert.deepEqual(await check({ how: "nothing", slot: "x" }), ["how"]);
  assert.deepEqual(await check({ how: "connection", slot: "x" }), ["connection"]);
  // A field that isn't shown has no value, whatever was sent.
  assert.deepEqual(await check({ how: "connection", connection, slot: "x", url: "y" }), []);

  const secret = `secret-${crypto.randomUUID()}`;
  const agent = await s.makeStack([
    s.own("mcp", { how: "connection", connection, slot: "search" }),
    { ...s.own("mcp", { how: "stand-in", url: "x", slot: "served" }), secrets: { token: secret } },
  ]);
  assert.deepEqual(s.given.applied.at(-1)?.values, { url: "x", slot: "served" });
  assert.deepEqual(s.given.applied.at(-1)?.secrets, { token: secret });
  const read = await s.calls.agents.get({ agent });
  assert.deepEqual(read.mcp.map((one) => one.slot).sort(), ["search", "served"]);
  // The connection there is is an exposure, and no unit; the one made is.
  assert.deepEqual(
    read.units.map((one) => [one.unit, one.title, one.provider, one.values]),
    [["mcp", "MCP", s.management.actorId, { how: "stand-in", url: "x", slot: "served" }]],
  );
  assert.ok(!JSON.stringify(read).includes(secret));
  // A way not on offer can't be saved: nothing could tell which of its fields are secret.
  const on = { provider: "Agents", creatable: "plain" };
  const templated = (values: object) =>
    s.calls.agents.saveTemplate({
      id: "served",
      title: "Served",
      description: "",
      base: on,
      units: [{ provider: "Management", unit: "mcp", values }],
    } as never);
  await assert.rejects(templated({ how: "gone", slot: "x", token: "y" }), refused("unknown"));
  await assert.rejects(
    templated({ how: "stand-in", url: "x", slot: "y", token: "z" }),
    refused("invalid"),
  );
  await templated({ how: "stand-in", url: "x", slot: "y" });

  // The same name twice is the same conflict as for any unit.
  assert.deepEqual(
    (
      await s.calls.agents.check({
        agent,
        unit: s.own("mcp", { how: "connection", connection, slot: "served" }),
      } as never)
    ).problems.map((one) => one.message),
    ["The name served is already taken."],
  );
  for (const one of read.units) await s.calls.agents.removeUnit({ agent, instance: one.instance });
  await s.calls.agents.unexpose({ agent, slot: "search" });
  assert.deepEqual((await s.calls.agents.get({ agent })).mcp, []);
  // And the person's own connection is still there, as the Connect page made it.
  assert.ok((await s.openActors()).includes(connection));
});

test("every unit on offer is listed, management's own among them", async (t) => {
  const s = await setup(t);
  const { bases, units } = await s.calls.agents.units({});
  assert.deepEqual(
    bases.map((one) => [one.id, one.providerName]),
    [
      ["plain", "Agents"],
      ["asking", "Agents"],
      ["working", "Agents"],
    ],
  );
  assert.deepEqual(
    units.map((one) => [one.id, one.providerName]),
    [
      ["mcp", "Management"],
      ["control", "Management"],
      ["skill", "Management"],
      ["memory", "Management"],
      ["files", "Units"],
      ["machine", "Units"],
      ["desk", "Units"],
      ["askew", "Units"],
      ["badge", "Units"],
      ["terminal", "Units"],
      ["computer", "Units"],
      ["runner", "Units"],
      ["closed", "Units"],
      ["vault", "Units"],
      ["paused", "Units"],
    ],
  );
  // What a host reads to leave a unit out of a stack that has it.
  assert.deepEqual(
    units.filter((one) => one.once).map((one) => one.id),
    ["memory", "desk", "badge"],
  );
  await s.calls.skills.add({ files: { "SKILL.md": SKILL("library-one") } });
  const again = (await s.calls.agents.units({})).units[2];
  assert.deepEqual(
    again?.form[0]?.options?.map((one) => one.value),
    ["library-one"],
  );
});

test("a stack is checked before anything runs, each problem on its unit", async (t) => {
  const s = await setup(t);
  const check = async (units: object[]) =>
    (await s.calls.agents.check({ stack: { base: s.base, units } } as never)).problems;
  assert.deepEqual(await check([s.unit("files", { folder: "/a" })]), []);
  assert.deepEqual(s.given.checked.at(-1), {
    unit: "files",
    values: { folder: "/a" },
    secrets: [],
  });

  // What the form says.
  assert.deepEqual(await check([s.unit("files")]), [
    { field: "folder", message: "Folder must be filled in.", unit: 0 },
  ]);
  assert.match(
    (await check([s.unit("files", { folder: "/a", token: "x" })]))[0]?.message as string,
    /secret/,
  );
  // The same connection from two units, and what an answer adds counts.
  assert.match(
    (
      await check([
        s.unit("files", { folder: "/a", extra: true }),
        s.own("connection", { connection: s.management.actorId, slot: "extra" }),
      ])
    )[0]?.message as string,
    /The name extra is already taken/,
  );
  // What a unit needs must come from above it.
  assert.match((await check([s.unit("terminal")]))[0]?.message as string, /from a unit above/);
  assert.match(
    (await check([s.unit("terminal"), s.unit("machine")]))[0]?.message as string,
    /from a unit above/,
  );
  assert.match(
    (await check([s.unit("machine"), s.unit("machine"), s.unit("terminal")]))[0]?.message as string,
    /pick which/,
  );
  assert.deepEqual(
    await check([
      s.unit("machine"),
      s.unit("machine"),
      s.unit("terminal", undefined, { needs: { computer: 1 } }),
    ]),
    [],
  );
  assert.match(
    (
      await check([
        s.unit("machine"),
        s.unit("files", { folder: "/a" }, { needs: { computer: 0 } }),
      ])
    )[0]?.message as string,
    /doesn't need computer/,
  );
  // The unit's own logic, by what it says; it sees a secret's name only.
  s.script.problems = [{ field: "folder", message: "No such folder." }];
  assert.deepEqual(
    await check([{ ...s.unit("files", { folder: "/a" }), secrets: { token: "hidden" } }]),
    [{ field: "folder", message: "No such folder.", unit: 0 }],
  );
  assert.deepEqual(s.given.checked.at(-1)?.secrets, ["token"]);
  delete s.script.problems;
  // And the base.
  assert.match(
    (
      await s.calls.agents.check({
        stack: { base: { ...s.base, creatable: "nothing" }, units: [] },
      })
    ).problems[0]?.message as string,
    /offers no/,
  );
});

test("what an answer adds is made, confirmed and recorded", async (t) => {
  const s = await setup(t);
  const agent = await s.makeStack([s.unit("files", { folder: "/a", extra: true })]);
  assert.deepEqual((await s.calls.agents.get({ agent })).mcp.map((m) => m.slot).sort(), [
    "extra",
    "files",
  ]);
});

test("a unit that doesn't give the result it declared undoes the creation", async (t) => {
  const s = await setup(t);
  const actors = await s.openActors();
  s.script.noResults = true;
  await assert.rejects(s.makeStack([s.unit("machine"), s.unit("terminal")]), refused("failed"));
  assert.deepEqual(await s.openActors(), actors);
});

test("the Skill and Connection units are exposures: no unit of the stack gave them, and they read back as the person's own", async (t) => {
  const s = await setup(t);
  await s.calls.skills.add({ files: { "SKILL.md": SKILL("handy") } });
  const connection = await s.picked();
  const agent = await s.makeStack([
    s.own("skill", { skill: "handy" }),
    s.own("connection", { connection, slot: "search" }),
  ]);
  const read = await s.calls.agents.get({ agent });
  assert.deepEqual(read.units, []);
  assert.deepEqual(
    read.skills.map((one) => [one.name, one.instance]),
    [["handy", undefined]],
  );
  assert.deepEqual(
    read.mcp.map((one) => [one.slot, one.connection, one.instance]),
    [["search", connection, undefined]],
  );
  // No record of a unit: it is what is exposed. An exposure made by hand reads the same way.
  const kept = JSON.parse(readFileSync(join(s.dir, "manager.json"), "utf8"));
  assert.deepEqual(kept.agents[agent].units, []);

  await s.calls.agents.unexpose({ agent, skill: "handy" });
  await s.calls.agents.unexpose({ agent, slot: "search" });
  const after = await s.calls.agents.get({ agent });
  assert.deepEqual([after.units, after.skills, after.mcp], [[], [], []]);
  // Added to a living agent, the instance it is given takes it off again.
  const { instance } = await s.calls.agents.addUnit({
    agent,
    unit: s.own("skill", { skill: "handy" }),
  } as never);
  assert.deepEqual(
    (await s.calls.agents.get({ agent })).skills.map((one) => [one.name, one.instance]),
    [["handy", undefined]],
  );
  await s.calls.agents.removeUnit({ agent, instance });
  assert.deepEqual((await s.calls.agents.get({ agent })).skills, []);
  await assert.rejects(
    s.calls.agents.removeUnit({ agent, instance: "slot:settings" }),
    refused("unknown"),
    "its other slots aren't units",
  );
  assert.ok((await s.bindingsOf(agent)).some((b) => b.slot === "settings"));
  await assert.rejects(s.makeStack([s.own("skill", { skill: "nothing" })]), refused("invalid"));
});

test("a unit can be added to a living agent and removed, with what it made", async (t) => {
  const s = await setup(t);
  const agent = await s.makeStack([s.unit("machine")]);
  const channel = s.agentChannel(agent);
  await until(() => channel.slots.settings.bound);
  await new Promise((resolve) => setTimeout(resolve, 200));
  const computer = (await s.calls.agents.get({ agent })).units[0]?.instance as string;

  const { instance } = await s.calls.agents.addUnit({
    agent,
    unit: s.unit("terminal"),
    needs: { computer },
  });
  assert.deepEqual(s.given.applied.at(-1)?.needs, { computer: "computer-handle" });
  const read = await s.calls.agents.get({ agent });
  assert.equal(read.mcp[0]?.slot, "terminal");
  assert.equal(read.mcp[0]?.instance, instance);
  await assert.rejects(
    s.calls.agents.addUnit({ agent, unit: s.unit("terminal") }),
    refused("invalid"),
    "that connection is already there",
  );
  assert.deepEqual(
    (await s.calls.agents.check({ agent, unit: s.unit("terminal") })).problems.map(
      (p) => p.message,
    ),
    ["The name terminal is already taken."],
  );

  const added = await s.calls.agents.addUnit({ agent, unit: s.unit("files", { folder: "/a" }) });
  assert.deepEqual(
    (await settingsRead(channel)).skills.map((one) => one.name),
    ["notes"],
  );
  const actors = await s.openActors();
  await s.calls.agents.removeUnit({ agent, instance: added.instance });
  assert.equal((await s.openActors()).length, actors.length - 1);
  assert.deepEqual((await settingsRead(channel)).skills, []);
  await s.calls.agents.removeUnit({ agent, instance });
  await s.calls.agents.removeUnit({ agent, instance: computer });
  assert.deepEqual((await s.calls.agents.get({ agent })).units, []);
  await assert.rejects(s.calls.agents.removeUnit({ agent, instance }), refused("unknown"));
});

test("a unit taken off and added back changed keeps its place, and can't go above one it needs", async (t) => {
  const s = await setup(t);
  const agent = await s.makeStack([
    s.unit("machine"),
    s.unit("files", { folder: "/a" }),
    s.unit("badge"),
  ]);
  const stack = async () =>
    (await s.calls.agents.get({ agent })).units.map((one) =>
      [one.unit, one.values.folder].filter(Boolean).join(" "),
    );
  assert.deepEqual(await stack(), ["machine", "files /a", "badge"]);
  const files = (await s.calls.agents.get({ agent })).units[1]?.instance as string;
  // Changed, as setup does: taken off, then added back where it was.
  await s.calls.agents.removeUnit({ agent, instance: files });
  await s.calls.agents.addUnit({ agent, unit: s.unit("files", { folder: "/b" }), at: 1 });
  assert.deepEqual(await stack(), ["machine", "files /b", "badge"]);
  // With no place, or one past the last, it goes below those there are.
  const badge = (await s.calls.agents.get({ agent })).units[2]?.instance as string;
  await s.calls.agents.removeUnit({ agent, instance: badge });
  await s.calls.agents.addUnit({ agent, unit: s.unit("badge"), at: 9 });
  assert.deepEqual(await stack(), ["machine", "files /b", "badge"]);
  // A unit can't go above one it needs: the terminal needs the machine's computer. A check says
  // so before anything runs.
  const computer = (await s.calls.agents.get({ agent })).units[0]?.instance as string;
  assert.deepEqual(
    (
      await s.calls.agents.check({ agent, unit: s.unit("terminal"), needs: { computer }, at: 0 })
    ).problems.map((p) => p.message),
    ["It needs Machine, which is below that place."],
  );
  await assert.rejects(
    s.calls.agents.addUnit({ agent, unit: s.unit("terminal"), needs: { computer }, at: 0 }),
    (error: Error & { code?: string }) =>
      error.code === "invalid" && /needs Machine, which is below that place/.test(error.message),
  );
  await s.calls.agents.addUnit({ agent, unit: s.unit("terminal"), needs: { computer }, at: 1 });
  assert.deepEqual(await stack(), ["machine", "terminal", "files /b", "badge"]);
});

test("adding a unit is all or none on the living agent", async (t) => {
  const s = await setup(t);
  const agent = await s.makeStack([]);
  const actors = await s.openActors();
  const records = readFileSync(join(s.dir, "manager.json"), "utf8");
  s.script.noTools = true;
  await assert.rejects(s.calls.agents.addUnit({ agent, unit: s.unit("files", { folder: "/a" }) }));
  delete s.script.noTools;
  assert.deepEqual(await s.openActors(), actors);
  assert.equal(readFileSync(join(s.dir, "manager.json"), "utf8"), records);
  s.script.fail = "skill";
  await assert.rejects(s.calls.agents.addUnit({ agent, unit: s.unit("files", { folder: "/a" }) }));
  assert.deepEqual(await s.openActors(), actors);
  assert.equal(readFileSync(join(s.dir, "manager.json"), "utf8"), records);
  assert.deepEqual((await s.calls.agents.get({ agent })).units, []);
});

test("a template prefills a stack, nothing in it is locked, and it holds no secret", async (t) => {
  const s = await setup(t);
  const template = {
    id: "reader",
    title: "Reader",
    description: "Reads.",
    base: { provider: "Agents", creatable: "plain" },
    units: [{ provider: "Units", unit: "files", values: { folder: "/prefilled" } }],
  };
  await s.calls.agents.saveTemplate(template);
  assert.deepEqual((await s.calls.agents.templates({})).templates, [template]);

  const secret = `secret-${crypto.randomUUID()}`;
  const { agent } = await s.calls.agents.create({
    template: "reader",
    name: "From it",
    fill: [{ values: { extra: true }, secrets: { token: secret } }],
  });
  assert.deepEqual(s.given.applied.at(-1)?.values, { folder: "/prefilled", extra: true });
  assert.deepEqual(s.given.applied.at(-1)?.secrets, { token: secret });
  assert.equal((await s.calls.agents.get({ agent })).template, "reader");
  assert.equal((await s.calls.agents.list({})).agents[0]?.template, "reader");
  const { agent: changed } = await s.calls.agents.create({
    template: "reader",
    name: "Changed",
    fill: [{ values: { folder: "/mine" } }],
  });
  assert.deepEqual((await s.calls.agents.get({ agent: changed })).units[0]?.values, {
    folder: "/mine",
  });

  // A copy changes without its source being touched.
  await s.calls.agents.saveTemplate({ ...template, id: "copy", from: "reader", units: [] });
  await s.calls.agents.removeTemplate({ id: "reader" });
  assert.deepEqual(
    (await s.calls.agents.templates({})).templates.map((one) => [one.id, one.from]),
    [["copy", "reader"]],
  );
  await assert.rejects(s.calls.agents.removeTemplate({ id: "reader" }), refused("unknown"));

  await assert.rejects(
    s.calls.agents.saveTemplate({
      ...template,
      units: [{ provider: "Units", unit: "files", values: { token: "kept" } }],
    }),
    refused("invalid"),
  );
  await assert.rejects(
    s.calls.agents.saveTemplate({
      ...template,
      units: [{ provider: "Units", unit: "nothing" }],
    }),
    refused("unknown"),
  );
  await assert.rejects(
    s.calls.agents.create({ template: "nothing", name: "X" }),
    refused("unknown"),
  );
  await assert.rejects(
    s.calls.agents.create({ template: "copy", name: "X", fill: [{}] }),
    refused("invalid"),
  );

  const everything = [
    readFileSync(join(s.dir, "manager.json"), "utf8"),
    JSON.stringify(await s.calls.agents.get({ agent })),
    JSON.stringify(s.hub.state.audit(0, 100_000)),
  ].join("\n");
  assert.ok(!everything.includes(secret));
});

test("a problem with a long value still comes back", async (t) => {
  const s = await setup(t);
  const { problems } = await s.calls.agents.check({
    stack: {
      base: s.base,
      units: [s.own("connection", { connection: s.management.actorId, slot: "x".repeat(3000) })],
    },
  } as never);
  assert.ok(problems.length > 0);
  assert.ok(problems.every((one) => one.message.length <= 2000));
});

test("an empty name is no name", async (t) => {
  const s = await setup(t);
  const agent = await s.makeStack([]);
  const connection = await s.picked();
  const unit = s.own("connection", { connection, slot: "" });
  assert.deepEqual((await s.calls.agents.check({ agent, unit } as never)).problems, [
    { field: "slot", message: "Name must be filled in." },
  ]);
});

test("a name the agent already holds is refused in the check", async (t) => {
  const s = await setup(t);
  const agent = await s.makeStack([]);
  const connection = await s.picked();
  const unit = s.own("connection", { connection, slot: "settings" });
  assert.deepEqual(
    (await s.calls.agents.check({ agent, unit } as never)).problems.map((one) => one.message),
    ["The name settings is already taken."],
  );
});

test("changes to one agent happen one at a time", async (t) => {
  const s = await setup(t);
  await s.calls.skills.add({ files: { "SKILL.md": SKILL("handy") } });
  const agent = await s.makeStack([]);
  const skill = s.own("skill", { skill: "handy" });
  // Two calls sent together reach management in either order: the Hub checks each on its own.
  // One is made; the other finds the skill already given and is refused.
  const both = await Promise.allSettled([
    s.calls.agents.addUnit({ agent, unit: skill } as never),
    s.calls.agents.addUnit({ agent, unit: skill } as never),
  ]);
  assert.deepEqual(both.map((one) => one.status).sort(), ["fulfilled", "rejected"]);
  const refusal = both.find((one) => one.status === "rejected")?.reason as Error;
  assert.equal(refusal.message, "Two units give the skill handy.");
  assert.equal((await s.calls.agents.get({ agent })).skills.length, 1);

  // Removing the agent waits for a unit being added, so the unit goes with it. The removal is
  // sent from inside the apply, so the addition is already under way; the apply stays open 50 ms
  // so the removal reaches management meanwhile. If it arrives later, the test passes without
  // showing the wait.
  let removing: Promise<unknown> | undefined;
  s.script.during = async () => {
    delete s.script.during;
    removing = s.calls.agents.remove({ agent });
    await new Promise((resolve) => setTimeout(resolve, 50));
  };
  await s.calls.agents.addUnit({ agent, unit: s.unit("machine") });
  await removing;
  assert.equal(s.given.removed.length, 2);
  assert.equal(s.given.removed[1], agent);
});

test("a creation that fails leaves a skill another creation is using", async (t) => {
  const s = await setup(t);
  const stack = [s.unit("files", { folder: "/a" }), s.unit("machine")];
  let calls = 0;
  let held = false;
  let release = () => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let second: Promise<string> | undefined;
  s.script.during = async () => {
    calls++;
    if (calls === 2) {
      second = s.makeStack(stack, "Second");
      await until(() => held);
      throw new Refused("failed", "On cue.");
    }
    if (calls === 4) {
      held = true;
      await gate;
    }
  };
  await assert.rejects(s.makeStack(stack, "First"));
  release();
  const agent = (await second) as string;
  assert.deepEqual((await s.calls.skills.get({ name: "notes" })).agents, [agent]);
});

test("what came with a unit goes with the unit", async (t) => {
  const s = await setup(t);
  const agent = await s.makeStack([s.unit("files", { folder: "/a" })]);
  await assert.rejects(s.calls.agents.unexpose({ agent, slot: "files" }), refused("state"));
  await assert.rejects(s.calls.agents.unexpose({ agent, skill: "notes" }), refused("state"));
  assert.equal((await s.calls.agents.get({ agent })).mcp.length, 1);
  // The library is the person's: a skill taken out of it leaves the unit's list too.
  await s.calls.skills.remove({ name: "notes" });
  const kept = JSON.parse(readFileSync(join(s.dir, "manager.json"), "utf8"));
  assert.deepEqual(kept.agents[agent].units[0].skills, []);
});

test("a connection the Connection unit gives stands as the connection does", async (t) => {
  const s = await setup(t);
  const connection = await s.picked();
  const agent = await s.makeStack([s.own("connection", { connection, slot: "search" })]);
  const state = async () => (await s.calls.agents.get({ agent })).mcp[0]?.status.state;
  assert.equal(await state(), "connected");
  const { bindings } = await s.person.slots.bindings.call.list({ actor: s.management.actorId });
  const slot = bindings.find((b) => b.provider === s.unitsActor.actorId)?.slot as string;
  await s.person.slots.grants.call.unexpose({ to: s.management.actorId, slot });
  for (let i = 0; (await state()) !== "down"; i++) {
    assert.ok(i < 300, "it never read as down");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
});

test("records a later version wrote are read: what an agent holds keeps the members this version doesn't know, and answers without them", async (t) => {
  const s = await setup(t);
  const { agent } = await s.calls.agents.create({
    stack: { base: s.base, units: [s.unit("desk")] },
    name: "Holder",
  });
  await s.calls.agents.saveTemplate({
    id: "kept",
    title: "Kept",
    description: "",
    base: { provider: "Agents", creatable: "plain" },
    units: [{ provider: "Units", unit: "badge" }],
  });
  const before = await s.calls.agents.get({ agent });
  // As a later version might keep them: a member of a row, of a view, of what it holds and of a
  // template.
  await s.restart((kept) => {
    const records = kept as unknown as {
      agents: Record<string, { capabilities: { views: { fixed?: object[] }[] }[] }>;
      templates: Record<string, object>;
    };
    const held = records.agents[agent]?.capabilities[0] as {
      surfaces: object[];
      views: { fixed: object[] }[];
    };
    Object.assign(held.surfaces[0] as object, { later: "s" });
    Object.assign(held.views[0]?.fixed[0] as object, { later: "r" });
    Object.assign(held.views[0] as object, { later: true });
    Object.assign(held, { later: 1 });
    Object.assign(records.templates.kept as object, { later: "x" });
  });
  const after = await s.calls.agents.get({ agent });
  assert.deepEqual(after.capabilities, before.capabilities, "answered as this version knows them");
  assert.deepEqual(
    (await s.calls.agents.templates({})).templates.map((one) => one.id),
    ["kept"],
  );
  // Saved again, what it holds still has them, for a later version to read; a template, whose
  // members say how an agent is built, is kept as this version knows it.
  await s.calls.agents.saveTemplate({
    id: "another",
    title: "Another",
    description: "",
    base: { provider: "Agents", creatable: "plain" },
    units: [],
  });
  const saved = JSON.parse(readFileSync(join(s.dir, "manager.json"), "utf8")) as {
    agents: Record<string, { capabilities: Record<string, unknown>[] }>;
    templates: Record<string, Record<string, unknown>>;
  };
  assert.equal(saved.templates.kept?.later, undefined);
  const held = saved.agents[agent]?.capabilities[0] as {
    later?: number;
    surfaces: { later?: string }[];
    views: { later?: true; fixed?: { later?: string }[] }[];
  };
  assert.equal(held.later, 1);
  assert.equal(held.surfaces[0]?.later, "s");
  assert.equal(held.views[0]?.later, true);
  assert.equal(held.views[0]?.fixed?.[0]?.later, "r");
  // What it left out is said once.
  assert.deepEqual(
    s.warned.filter(({ line }) => line.includes("what a later version wrote")),
    [
      {
        line: "Management's records hold what a later version wrote: left out.",
        fields: { left: ["templates.kept.later"] },
      },
    ],
  );
  // What this version can't read for another reason still sets them aside, a member it doesn't
  // know where it reads strictly beside it too.
  await s.restart((kept) => {
    const records = kept as unknown as {
      agents: Record<string, { capabilities: { person: object; views: { fixed: object[] }[] }[] }>;
    };
    const held = records.agents[agent]?.capabilities[0];
    Object.assign(held?.views[0]?.fixed[0] as object, { value: 5 });
    Object.assign(held?.person as object, { later: 1 });
  });
  assert.deepEqual((await s.calls.agents.list({})).agents, []);
});

test("an agent from before units reads and goes as it did", async (t) => {
  const s = await setup(t);
  const { agent } = await s.calls.agents.create({
    stack: { base: s.base, units: [] },
    name: "Old",
  });
  const connection = await s.picked();
  await s.calls.agents.expose({ agent, connection, as: "search" });
  await s.restart((kept) => {
    delete kept.templates;
    delete kept.instances;
    delete (kept.agents as unknown as Record<string, { units?: unknown }>)[agent]?.units;
  });
  const read = await s.calls.agents.get({ agent });
  assert.deepEqual(read.units, []);
  assert.deepEqual(
    read.mcp.map((one) => [one.slot, one.instance, one.status.state]),
    [["search", undefined, "connected"]],
  );
  assert.deepEqual((await s.calls.agents.templates({})).templates, []);
  await s.calls.agents.remove({ agent });
  assert.deepEqual((await s.calls.agents.list({})).agents, []);
  // A connection the person made before units goes through the provider, by its own id.
  await s.calls.connections.remove({ connection });
  assert.ok(s.given.removed.includes(connection));
  assert.ok(!(await s.openActors()).includes(connection));
});

test("a connection the person makes is a unit that makes one, with no agent yet", async (t) => {
  const s = await setup(t);
  const [provider] = (await s.calls.connections.providers({})).providers;
  assert.deepEqual(provider?.kinds.slice(0, 1), [
    {
      kind: "stand-in",
      title: "Stand-in",
      params: {
        type: "object",
        properties: { url: { type: "string", title: "Address" } },
        required: [],
      },
      secrets: { type: "object", properties: { token: { type: "string", title: "Token" } } },
    },
  ]);
  const { connection } = await s.calls.connections.create({
    provider: s.unitsActor.actorId,
    kind: "stand-in",
    params: { url: "x" },
    name: "Made",
  });
  assert.deepEqual(s.given.applied.at(-1), {
    unit: "stand-in",
    values: { url: "x", slot: "tools" },
    secrets: {},
    needs: {},
    agent: "person",
  });
  assert.equal((await s.calls.connections.get({ connection })).status.state, "connected");
  await assert.rejects(
    s.calls.connections.create({
      provider: s.unitsActor.actorId,
      kind: "files",
      params: { folder: "/a" },
      name: "Not a kind",
    }),
    refused("invalid"),
  );
  await assert.rejects(
    s.calls.connections.create({
      provider: s.unitsActor.actorId,
      kind: "stand-in",
      params: { unknown: "x" },
      name: "Unknown",
    }),
    refused("invalid"),
  );
  await s.calls.connections.remove({ connection });
  assert.equal(s.given.removed.length, 1);
  await assert.rejects(s.calls.connections.get({ connection }), refused("unknown"));
});

test("exposing a connection is a Hub binding and nothing else; removing one takes its exposures", async (t) => {
  const s = await setup(t);
  const { agent } = await s.calls.agents.create({
    stack: { base: s.base, units: [] },
    name: "Pat",
  });
  const connection = await s.picked();
  const before = readFileSync(join(s.dir, "manager.json"), "utf8");
  const { slot } = await s.calls.agents.expose({ agent, connection, as: "search" });
  assert.equal(slot, "search");
  assert.equal(readFileSync(join(s.dir, "manager.json"), "utf8"), before);
  assert.ok((await s.bindingsOf(agent)).some((b) => b.slot === "search" && b.exposed));
  assert.equal((await s.calls.agents.get({ agent })).mcp[0]?.connection, connection);
  await s.calls.agents.unexpose({ agent, slot: "search" });
  assert.deepEqual((await s.calls.agents.get({ agent })).mcp, []);

  await s.calls.agents.expose({ agent, connection, as: "search" });
  await s.calls.connections.remove({ connection });
  assert.deepEqual((await s.calls.agents.get({ agent })).mcp, []);
  await assert.rejects(s.calls.connections.get({ connection }), refused("unknown"));
  await assert.rejects(s.calls.agents.expose({ agent, skill: "nothing" }), refused("unknown"));
});

test("secrets pass through to the provider, and management keeps none", async (t) => {
  const s = await setup(t);
  const secret = `secret-${crypto.randomUUID()}`;
  const { connection } = await s.calls.connections.create({
    provider: s.unitsActor.actorId,
    kind: "stand-in",
    params: { url: "x" },
    secrets: { token: secret },
    name: "With a secret",
  });
  assert.deepEqual(s.given.secrets.at(-1), { token: secret });
  const read = await s.calls.connections.get({ connection });
  assert.equal(read.origin?.kind, "stand-in");
  const everything = [
    readFileSync(join(s.dir, "manager.json"), "utf8"),
    JSON.stringify(read),
    JSON.stringify(s.hub.state.audit(0, 100_000)),
  ].join("\n");
  assert.ok(!everything.includes(secret));
});

test("a skill comes from a folder or as files, with its name from its front matter", async (t) => {
  const s = await setup(t);
  const folder = join(s.dir, "..", "a-skill");
  mkdirSync(join(folder, "refs"), { recursive: true });
  writeFileSync(join(folder, "SKILL.md"), SKILL("from-folder"));
  writeFileSync(join(folder, "refs", "a.md"), "A.");
  writeFileSync(join(folder, ".DS_Store"), Buffer.from([0xff, 0xfe, 0x00]));
  assert.deepEqual(await s.calls.skills.add({ path: folder }), {
    name: "from-folder",
    description: "The from-folder skill.",
  });
  const read = await s.calls.skills.get({ name: "from-folder" });
  assert.deepEqual(read.files, ["SKILL.md", "refs/a.md"]);
  assert.deepEqual(read.agents, []);
  assert.deepEqual(
    (await s.calls.skills.list({})).skills.map((one) => one.name),
    ["from-folder"],
  );
  await assert.rejects(s.calls.skills.add({ files: { "x.md": "x" } }), refused("invalid"));
  await assert.rejects(
    s.calls.skills.add({ files: { "SKILL.md": "No front matter." } }),
    refused("invalid"),
  );
  await assert.rejects(
    s.calls.skills.add({ files: { "SKILL.md": "---\nname: Not Valid\ndescription: x\n---\n" } }),
    refused("invalid"),
  );
  await assert.rejects(s.calls.skills.add({ path: join(folder, "nothing") }), refused("invalid"));
  // A link could reach outside the folder, so a folder holding one isn't taken.
  symlinkSync("/etc/hosts", join(folder, "refs", "hosts"));
  await assert.rejects(s.calls.skills.add({ path: folder }), refused("invalid"));
  writeFileSync(join(folder, "refs", "hosts2"), Buffer.from([0xff, 0xfe, 0x00]));
  rmSync(join(folder, "refs", "hosts"));
  await assert.rejects(s.calls.skills.add({ path: folder }), refused("invalid"));
  await s.calls.skills.remove({ name: "from-folder" });
  await assert.rejects(s.calls.skills.get({ name: "from-folder" }), refused("unknown"));
  await assert.rejects(s.calls.skills.remove({ name: "from-folder" }), refused("unknown"));
});
