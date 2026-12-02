// What the control unit's scopes let an agent reach: other agents, connections, skills, templates
// and units of its own, and the control log that keeps each change and refusal.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import {
  type ChatCalls,
  delegating,
  refused,
  SKILL,
  setup,
  type ToolCalls,
} from "./manager-kit.ts";

test("what an agent can see of connections is what its scope says", async (t) => {
  const s = await delegating(t);
  const connection = await s.picked();
  const { tools } = await s.parent({ templates: ["helper"], agents: "all" }, undefined, "Nosy");
  const other = await s.makeStack([s.own("connection", { connection, slot: "search" })], "Other");
  const got = JSON.parse(
    (await tools.call({ name: "agent_get", arguments: { agent: other } })).output,
  );
  assert.deepEqual(Object.keys(got.mcp[0]).sort(), ["slot", "status"]);
  const units = JSON.parse((await tools.call({ name: "unit_list", arguments: {} })).output).units;
  const places = units
    .find((one: { id: string }) => one.id === "control")
    .form.find((field: { id: string }) => field.id === "places");
  assert.deepEqual(
    places.options.map((one: { value: string }) => one.value),
    ["own", "new"],
  );
});

test("each scope gives exactly its tools", async (t) => {
  const s = await delegating(t);
  // Control's own three, which it holds at every scope.
  const own = ["capability_list", "capability_mount", "capability_unmount"];
  const names = async (values: object, name: string) =>
    (await s.names((await s.parent(values, undefined, name)).tools)).filter(
      (one) => !one.startsWith("create_") && !own.includes(one),
    );
  assert.deepEqual(await names({ templates: ["helper"], agents: "none" }, "None"), []);
  assert.deepEqual(
    await names(
      { templates: ["helper"], agents: "none", connections: "see", skills: "see" },
      "See",
    ),
    ["connection_list", "connection_get", "skill_list", "skill_get"],
  );
  assert.deepEqual(
    await names(
      { templates: ["helper"], agents: "none", connections: "use", skills: "use" },
      "Use",
    ),
    [
      "connection_list",
      "connection_get",
      "connection_expose",
      "connection_unexpose",
      "skill_list",
      "skill_get",
      "skill_expose",
      "skill_unexpose",
    ],
  );
  const none = await s.parent({ templates: ["helper"], agents: "none" }, undefined, "Nothing");
  assert.deepEqual(await s.names(none.tools), own);
  const tried = await none.tools.call({
    name: "create_helper",
    arguments: { name: "X", purpose: "P." },
  });
  assert.equal(tried.failed, true, "no create without agents");
  const unknown = await none.tools.call({ name: "agent_list", arguments: {} });
  assert.equal(unknown.failed, true, "nor a tool it wasn't given");
});

test("with all, an agent reaches every other agent, and removes only its own line", async (t) => {
  const s = await delegating(t);
  const other = await s.makeStack([], "Other");
  const { agent: boss, tools } = await s.parent(
    { templates: ["deputy", "helper"], agents: "all", depth: 2 },
    undefined,
    "Boss",
  );
  const call = (name: string, args: object) => tools.call({ name, arguments: args });
  const listed = JSON.parse((await call("agent_list", {})).output).agents.map(
    (one: { agent: string }) => one.agent,
  );
  assert.ok(listed.includes(other) && !listed.includes(boss));
  const removing = await call("agent_remove", { agent: other });
  assert.equal(removing.failed, true, "not its own");
  assert.equal(
    (await call("agent_add_unit", { agent: other, provider: "x", unit: "y" })).failed,
    true,
  );
  // Its own, and theirs, at any depth.
  const deputy = await s.made(tools, "create_deputy", { name: "Deputy", purpose: "P." });
  const deputyTools = await s.exposedTo<ToolCalls>(deputy, "control");
  const grandchild = await s.made(deputyTools, "create_helper", { name: "Kid", purpose: "P." });
  const removed = await call("agent_remove", { agent: grandchild });
  assert.equal(removed.failed, undefined, removed.output);
  assert.ok(!(await s.openActors()).includes(grandchild));
});

test("with all, an agent talks to every other agent from itself, as agents come and go and its unit changes", async (t) => {
  const s = await delegating(t);
  // Agents that keep a record of their work: only its own gives it their Work.
  await s.calls.agents.saveTemplate({
    id: "workhand",
    title: "workhand",
    description: "The workhand.",
    base: { provider: "Agents", creatable: "working" },
    units: [],
  });
  const { agent: other } = await s.calls.agents.create({ template: "workhand", name: "Other" });
  const { agent: boss, tools } = await s.parent(
    { templates: ["workhand"], agents: "all" },
    undefined,
    "Boss",
  );
  const reachedBy = async (kind: string) =>
    (await s.bindingsOf(boss))
      .filter((one) => one.consumer === boss && one.slot.startsWith(kind))
      .map((one) => one.provider)
      .sort();
  const talksTo = async (want: string[], why: string) => {
    for (
      let i = 0;
      JSON.stringify(await reachedBy("chat_")) !== JSON.stringify([...want].sort());
      i++
    ) {
      assert.ok(i < 300, `${why}: ${JSON.stringify(await reachedBy("chat_"))}`);
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  };
  // Every other agent's conversations, and not its own, as it is made.
  await talksTo([other], "it never reached the other agent");
  // From itself: the other agent's conversation is with it.
  const talk = await s.exposedTo<ChatCalls>(boss, `chat_${other}`);
  await talk.send({ text: "Status?" });
  assert.deepEqual(
    s.chats.get(other)?.map((one) => [one.with, one.text]),
    [[boss, "Status?"]],
  );
  // One made later, by the person or by it, is reached too; Work only of its own.
  const later = await s.makeStack([], "Later");
  const kid = await s.made(tools, "create_workhand", { name: "Kid", purpose: "P." });
  await talksTo([other, later, kid], "it never reached the agents made later");
  for (let i = 0; JSON.stringify(await reachedBy("work_")) !== JSON.stringify([kid]); i++) {
    assert.ok(
      i < 300,
      `its own Work was never reached: ${JSON.stringify(await reachedBy("work_"))}`,
    );
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  // One removed goes from it.
  await s.calls.agents.remove({ agent: later });
  await talksTo([other, kid], "a removed agent stayed");
  // With no agents unit it reaches none; at "own", only its own; at "all" again, every other.
  const control = (await s.calls.agents.get({ agent: boss })).units.find(
    (one) => one.unit === "control",
  )?.instance as string;
  await s.calls.agents.removeUnit({ agent: boss, instance: control });
  assert.deepEqual(await reachedBy("chat_"), []);
  assert.deepEqual(await reachedBy("work_"), []);
  const { instance } = await s.calls.agents.addUnit({
    agent: boss,
    unit: s.agentsUnit({ templates: ["workhand"] }),
  } as never);
  await talksTo([kid], "at own it never reached its own");
  await s.calls.agents.removeUnit({ agent: boss, instance });
  await s.calls.agents.addUnit({
    agent: boss,
    unit: s.agentsUnit({ templates: ["workhand"], agents: "all" }),
  } as never);
  await talksTo([other, kid], "at all again it never reached every other agent");
  for (let i = 0; JSON.stringify(await reachedBy("work_")) !== JSON.stringify([kid]); i++) {
    assert.ok(i < 300, "its own Work was never reached again");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
});

test("an agent gives only connections listed for it, or its own, and only to itself or its own", async (t) => {
  const s = await delegating(t);
  const listed = await s.picked();
  const unlisted = await s.picked();
  await s.calls.skills.add({ files: { "SKILL.md": SKILL("handy") } });
  const { agent: parent, tools } = await s.parent(
    { templates: ["helper"], connections: "use", listed: [listed], skills: "use" },
    undefined,
    "Giver",
  );
  const other = await s.makeStack([], "Other");
  const call = (name: string, args: object) => tools.call({ name, arguments: args });
  assert.equal((await call("connection_expose", { connection: unlisted, as: "x" })).failed, true);
  const given = await call("connection_expose", { connection: listed, as: "search" });
  assert.equal(given.failed, undefined, given.output);
  assert.ok((await s.bindingsOf(parent)).some((b) => b.slot === "search" && b.provider === listed));
  assert.equal(
    (await call("connection_expose", { agent: other, connection: listed, as: "x" })).failed,
    true,
    "not to another's agent",
  );
  const child = await s.made(tools, "create_helper", { name: "Kid", purpose: "P." });
  assert.equal(
    (await call("connection_expose", { agent: child, connection: listed, as: "s" })).failed,
    undefined,
  );
  assert.equal((await call("skill_expose", { agent: child, skill: "handy" })).failed, undefined);
  assert.deepEqual(
    (await s.calls.agents.get({ agent: child })).skills.map((one) => one.name),
    ["handy"],
  );
  // A skill's name is held to the interface's own, so it can't reach outside the library.
  for (const skill of ["../../../elsewhere", "..", "handy/../x"]) {
    assert.equal((await call("skill_expose", { skill })).failed, true, skill);
    assert.equal((await call("skill_get", { name: skill })).failed, true, skill);
  }
  // Its own control slot can't be taken away by it.
  assert.equal((await call("connection_unexpose", { slot: "control" })).failed, true);
  assert.equal((await call("connection_unexpose", { slot: "search" })).failed, undefined);
});

test("a unit an agent adds is held to what it may set", async (t) => {
  const s = await delegating(t);
  const { tools } = await s.parent({ templates: ["helper"] });
  const child = await s.made(tools, "create_helper", { name: "Kid", purpose: "P." });
  const add = (values: object, unit = "files") =>
    tools.call({
      name: "agent_add_unit",
      arguments: { agent: child, provider: s.unitsActor.actorId, unit, values },
    });
  assert.equal((await add({ folder: "/a" })).failed, undefined);
  assert.equal((await s.calls.agents.get({ agent: child })).units.length, 1);
  assert.match((await add({ mode: "x" }, "closed")).output, /can't set/);
  assert.match(
    (await add({ access: "terminal" }, "computer")).output,
    /only when an agent is made/,
  );
});

test("the control log keeps each change and each refusal", async (t) => {
  const s = await delegating(t);
  const { agent: parent, tools } = await s.parent({ templates: ["helper"] });
  const child = await s.made(tools, "create_helper", { name: "Kid", purpose: "P." });
  // Control's own changes reach the same handlers as the person's, and are kept once, as the
  // agent's.
  const added = await tools.call({
    name: "agent_add_unit",
    arguments: { agent: child, provider: s.unitsActor.actorId, unit: "machine", values: {} },
  });
  assert.equal(added.failed, undefined);
  const { instance } = JSON.parse(added.output) as { instance: string };
  await tools.call({ name: "agent_remove_unit", arguments: { agent: child, instance } });
  await tools.call({ name: "agent_stop", arguments: { agent: child } });
  await tools.call({ name: "agent_list", arguments: {} });
  await tools.call({ name: "agent_remove", arguments: { agent: "act_nobody" } });
  const { entries } = await s.calls.agents.activity({});
  assert.deepEqual(
    entries.map((one) => [one.tool, one.target, one.outcome]),
    [
      ["agent_remove", "act_nobody", "refused"],
      ["agent_stop", child, "done"],
      ["agent_remove_unit", child, "done"],
      ["agent_add_unit", child, "done"],
      ["create_helper", child, "done"],
      // The person made the parent.
      ["agent_create", parent, "done"],
    ],
  );
  assert.deepEqual(
    entries.map((one) =>
      one.caller === parent
        ? "parent"
        : one.caller === s.callerActor.actorId
          ? "person"
          : one.caller,
    ),
    ["parent", "parent", "parent", "parent", "parent", "person"],
  );
  assert.match(entries[0]?.reason ?? "", /no agent/);
  assert.deepEqual(
    (await s.calls.agents.activity({ agent: child })).entries.map((one) => one.tool),
    ["agent_stop", "agent_remove_unit", "agent_add_unit", "create_helper"],
  );
  const page = await s.calls.agents.activity({ limit: 1 });
  assert.equal(page.more, true);
  assert.equal(
    (await s.calls.agents.activity({ before: page.entries[0]?.seq })).entries[0]?.tool,
    "agent_stop",
  );
});

test("the person's own changes to an agent are kept in the control log, under control's names", async (t) => {
  const s = await setup(t);
  await s.calls.agents.saveTemplate({
    id: "reader",
    title: "Reader",
    description: "Reads.",
    base: { provider: "Agents", creatable: "plain" },
    units: [],
  });
  await s.calls.skills.add({ files: { "SKILL.md": SKILL("notes", "The person's own.") } });
  const { agent } = await s.calls.agents.create({ template: "reader", name: "Logged" });
  await s.calls.agents.stop({ agent });
  await s.calls.agents.start({ agent });
  const { instance } = await s.calls.agents.addUnit({ agent, unit: s.unit("machine") });
  await s.calls.agents.removeUnit({ agent, instance });
  await s.calls.agents.expose({ agent, skill: "notes" });
  await s.calls.agents.unexpose({ agent, skill: "notes" });
  await assert.rejects(s.calls.agents.expose({ agent, skill: "nothing-here" }));
  const stack = await s.calls.agents.create({ stack: { base: s.base, units: [] }, name: "Plain" });
  const said = (entries: { tool: string; target?: string; outcome: string }[]) =>
    entries.map((one) => [one.tool, one.target === agent ? "it" : one.target, one.outcome]);
  const { entries } = await s.calls.agents.activity({ agent });
  assert.deepEqual(said(entries), [
    ["skill_expose", "it", "refused"],
    ["skill_unexpose", "it", "done"],
    ["skill_expose", "it", "done"],
    ["agent_remove_unit", "it", "done"],
    ["agent_add_unit", "it", "done"],
    ["agent_start", "it", "done"],
    ["agent_stop", "it", "done"],
    ["create_reader", "it", "done"],
  ]);
  assert.ok(entries.every((one) => one.caller === s.callerActor.actorId));
  assert.match(entries[0]?.reason ?? "", /no skill nothing-here/);
  assert.deepEqual(said((await s.calls.agents.activity({ agent: stack.agent })).entries), [
    ["agent_create", stack.agent, "done"],
  ]);
  // A refusal that echoes a secret it was given keeps none of it.
  const secret = `secret-${crypto.randomUUID()}`;
  s.script.problems = [{ field: "token", message: `The token ${secret} won't do.` }];
  await assert.rejects(
    s.calls.agents.addUnit({
      agent,
      unit: { ...s.unit("files", { folder: "/a" }), secrets: { token: secret } },
    } as never),
  );
  delete s.script.problems;
  assert.ok(!readFileSync(join(s.dir, "activity.jsonl"), "utf8").includes(secret));
  // A creation refused is named by its template too, with why.
  await assert.rejects(s.calls.agents.create({ template: "reader", name: "" } as never));
  await assert.rejects(s.calls.agents.create({ template: "nowhere", name: "Lost" }));
  assert.deepEqual(said((await s.calls.agents.activity({ limit: 1 })).entries), [
    ["create_nowhere", undefined, "refused"],
  ]);
  // Removing is kept too, after the agent has gone.
  await s.calls.agents.remove({ agent });
  assert.deepEqual(said((await s.calls.agents.activity({ limit: 1 })).entries), [
    ["agent_remove", "it", "done"],
  ]);
});

test("a child's control unit holds no more than its parent's, scope by scope", async (t) => {
  const s = await delegating(t);
  const { tools } = await s.parent(
    { templates: ["deputy", "helper"], depth: 2, connections: "see", skills: "use" },
    undefined,
    "Scoped",
  );
  const beyond = async (values: object) =>
    (
      await tools.call({
        name: "create_deputy",
        arguments: { name: "More", purpose: "P.", units: { control: values } },
      })
    ).failed;
  assert.equal(await beyond({ agents: "all" }), true);
  assert.equal(await beyond({ connections: "use" }), true);
  assert.equal(await beyond({ skills: "add" }), true);
  assert.equal(await beyond({ saveTemplates: true }), true);
  const deputy = await s.made(tools, "create_deputy", {
    name: "Deputy",
    purpose: "P.",
    units: { control: { skills: "see" } },
  });
  const values = (await s.calls.agents.get({ agent: deputy })).units.find(
    (one) => one.unit === "control",
  )?.values;
  assert.deepEqual([values?.connections, values?.skills], ["none", "see"]);
});

test("an agent adds a connection by public address only, and it goes with the agent", async (t) => {
  const s = await delegating(t);
  const { agent, tools } = await s.parent(
    { templates: ["helper"], connections: "add" },
    undefined,
    "Adder",
  );
  const call = async (name: string, args: object) => {
    const answer = await tools.call({ name, arguments: args });
    return { ...answer, value: answer.failed ? undefined : JSON.parse(answer.output) };
  };
  const added = await call("connection_add", { name: "Search", url: "https://mcp.example.com/" });
  assert.equal(added.failed, undefined, added.output);
  const { connection } = added.value;
  assert.deepEqual(s.given.applied.at(-1)?.values, {
    url: "https://mcp.example.com/",
    public: true,
    slot: "tools",
  });
  assert.deepEqual(s.given.applied.at(-1)?.secrets, {}, "no token");
  const origin = (await s.calls.connections.get({ connection })).origin;
  assert.deepEqual([origin?.madeBy, origin?.madeFor], [agent, agent]);
  // Its own, so it may give it, without its being listed.
  const given = await call("connection_expose", { connection, as: "search" });
  assert.equal(given.failed, undefined, given.output);
  // One it didn't make isn't its to remove.
  const theirs = await s.picked();
  assert.equal((await call("connection_remove", { connection: theirs })).failed, true);
  assert.ok((await s.openActors()).includes(theirs));
  // It goes with the agent.
  await s.calls.agents.remove({ agent });
  assert.ok(!(await s.openActors()).includes(connection));
  await assert.rejects(s.calls.connections.get({ connection }), refused("unknown"));
});

test("an agent's skill takes no name there is, and only it and its agents see it", async (t) => {
  const s = await delegating(t);
  await s.calls.skills.add({ files: { "SKILL.md": SKILL("terminal", "The person's.") } });
  const { tools } = await s.parent(
    { templates: ["deputy"], skills: "add", depth: 2 },
    undefined,
    "Writer",
  );
  const call = (name: string, args: object) => tools.call({ name, arguments: args });
  const taken = await call("skill_add", { files: { "SKILL.md": SKILL("terminal", "Mine now.") } });
  assert.equal(taken.failed, true);
  assert.match((await s.calls.skills.get({ name: "terminal" })).text, /The person's/);
  const written = await call("skill_add", { files: { "SKILL.md": SKILL("notes-of-mine") } });
  assert.equal(written.failed, undefined, written.output);
  const seen = async (agentTools: ToolCalls) =>
    JSON.parse((await agentTools.call({ name: "skill_list", arguments: {} })).output).skills.map(
      (one: { name: string }) => one.name,
    );
  assert.ok((await seen(tools)).includes("notes-of-mine"));
  const deputy = await s.made(tools, "create_deputy", {
    name: "Deputy",
    purpose: "P.",
    units: { control: { skills: "see" } },
  });
  assert.ok(
    (await seen(await s.exposedTo<ToolCalls>(deputy, "control"))).includes("notes-of-mine"),
  );
  const other = await s.parent({ templates: ["helper"], skills: "add" }, undefined, "Other");
  assert.ok(!(await seen(other.tools)).includes("notes-of-mine"));
  assert.equal(
    (await other.tools.call({ name: "skill_get", arguments: { name: "notes-of-mine" } })).failed,
    true,
  );
  assert.equal(
    (await other.tools.call({ name: "skill_remove", arguments: { name: "notes-of-mine" } })).failed,
    true,
  );
  assert.equal(
    (await other.tools.call({ name: "skill_remove", arguments: { name: "terminal" } })).failed,
    true,
  );
  // Nor can another give it to itself, by name.
  assert.equal(
    (await other.tools.call({ name: "skill_expose", arguments: { skill: "notes-of-mine" } }))
      .failed,
    true,
  );
  // The person sees everything.
  assert.ok((await s.calls.skills.list({})).skills.some((one) => one.name === "notes-of-mine"));
  // Replaced by the person, it's the person's: the agent can no longer remove it.
  await s.calls.skills.add({ files: { "SKILL.md": SKILL("notes-of-mine", "The person's now.") } });
  assert.equal((await call("skill_remove", { name: "notes-of-mine" })).failed, true);
  assert.ok((await seen(other.tools)).includes("notes-of-mine"), "and everyone sees it");
});

test("an agent's template is its own, runs nothing, and stays within its bounds", async (t) => {
  const s = await delegating(t);
  const { tools } = await s.parent(
    { templates: ["helper"], saveTemplates: true, depth: 2, limit: 2 },
    undefined,
    "Saver",
  );
  const save = (template: object) => tools.call({ name: "template_save", arguments: { template } });
  const on = { provider: "Agents", creatable: "plain" };
  const template = (id: string, units: object[] = []) => ({
    id,
    title: id,
    description: "",
    base: on,
    units,
  });
  assert.match((await save(template("helper"))).output, /already/);
  assert.match(
    (
      await save(
        template("runs", [{ provider: "Units", unit: "runner", values: { program: "x" } }]),
      )
    ).output,
    /can't set Program/,
  );
  // Its template holds only what it could have given itself.
  const connection = await s.picked();
  for (const units of [
    [
      {
        provider: "Management",
        unit: "mcp",
        values: { how: "url", url: "http://127.0.0.1:9", slot: "h" },
      },
    ],
    [{ provider: "Management", unit: "connection", values: { connection, slot: "theirs" } }],
    [{ provider: "Management", unit: "skill", values: { skill: "anything" } }],
  ])
    assert.match((await save(template("sneak", units))).output, /can't set/);
  assert.equal(
    (
      await save(
        template("bigger", [
          { provider: "Management", unit: "control", values: { templates: ["helper"], limit: 5 } },
        ]),
      )
    ).failed,
    true,
  );
  assert.equal(
    (
      await save(
        template("deeper", [
          { provider: "Management", unit: "control", values: { templates: ["helper"], depth: 2 } },
        ]),
      )
    ).failed,
    true,
  );
  const mine = await save(
    template("mine", [{ provider: "Units", unit: "files", values: { folder: "/m" } }]),
  );
  assert.equal(mine.failed, undefined, mine.output);
  // It can create from it, though the person didn't list it.
  assert.ok((await s.names(tools)).includes("create_mine"));
  await s.made(tools, "create_mine", { name: "M", purpose: "P." });
  // Not another's to remove, nor the person's.
  const other = await s.parent({ templates: ["helper"], saveTemplates: true }, undefined, "Other");
  for (const id of ["mine", "helper"])
    assert.equal(
      (await other.tools.call({ name: "template_remove", arguments: { id } })).failed,
      true,
      id,
    );
  assert.equal(
    (await tools.call({ name: "template_remove", arguments: { id: "mine" } })).failed,
    undefined,
  );
  // Without the scope, there's no such tool.
  const plain = await s.parent({ templates: ["helper"] }, undefined, "Plain");
  assert.ok(!(await s.names(plain.tools)).includes("template_save"));
});

test("a unit's surfaces show on its agent, and only the person gets a ticket to one", async (t) => {
  const s = await delegating(t);
  const agent = await s.makeStack([s.unit("machine")]);
  const [unit] = (await s.calls.agents.get({ agent })).units;
  assert.deepEqual(unit?.status.surfaces, [
    { surface: "screen", protocol: "stand-in@1", operate: true },
  ]);
  const ticket = await s.calls.agents.live({
    agent,
    instance: unit?.instance as string,
    surface: "screen",
    mode: "operate",
  });
  assert.equal(ticket.protocol, "stand-in@1");
  assert.match(ticket.url, /\/operate$/);
  await assert.rejects(
    s.calls.agents.live({ agent, instance: "uni_none", surface: "screen", mode: "watch" }),
    refused("unknown"),
  );
  await assert.rejects(
    s.calls.agents.live({
      agent,
      instance: unit?.instance as string,
      surface: "nothing",
      mode: "watch",
    }),
    refused("unknown"),
  );
  // No control scope gives an agent one.
  const { tools } = await s.parent(
    {
      templates: ["helper"],
      agents: "all",
      connections: "add",
      skills: "add",
      saveTemplates: true,
    },
    undefined,
    "Everything",
  );
  assert.ok(!(await s.names(tools)).some((name) => name.includes("live")));
});

test("a parent's agents stay when it goes, as the person's", async (t) => {
  const s = await delegating(t);
  const { agent: parent, tools } = await s.parent({ templates: ["helper"] });
  const child = await s.made(tools, "create_helper", { name: "Kid", purpose: "P." });
  await s.calls.agents.remove({ agent: parent });
  assert.ok((await s.openActors()).includes(child));
  assert.deepEqual((await s.calls.agents.get({ agent: child })).parent, {
    agent: parent,
    name: "Parent",
    gone: true,
  });
  const entry = (await s.calls.agents.list({})).agents.find((one) => one.agent === child);
  assert.equal(entry?.parent?.gone, true);
  await s.calls.agents.remove({ agent: child });
});

test("an agent that can't be made leaves nothing, and its unit goes alone", async (t) => {
  const s = await delegating(t);
  const { agent: parent, tools } = await s.parent({ templates: ["prefilled"] });
  const actors = await s.openActors();
  s.script.fail = "apply";
  const failed = await tools.call({
    name: "create_prefilled",
    arguments: { name: "X", purpose: "P." },
  });
  assert.equal(failed.failed, true);
  delete s.script.fail;
  assert.deepEqual(await s.openActors(), actors);
  const unit = (await s.calls.agents.get({ agent: parent })).units[0];
  await s.calls.agents.removeUnit({ agent: parent, instance: unit?.instance as string });
  const after = await s.calls.agents.get({ agent: parent });
  assert.deepEqual([after.units, after.mcp, after.skills], [[], [], []]);
  assert.ok((await s.openActors()).includes(s.management.actorId), "management stays");
});
