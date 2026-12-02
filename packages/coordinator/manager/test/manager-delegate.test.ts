// An agent holding the control unit makes agents of its own: it reaches, messages, stops and
// removes them, makes them from templates within its limits, and shares its computer with them.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { chat, tools } from "@agentorg/interfaces";
import { reachOf } from "../src/control.ts";
import { AgentRecord } from "../src/records.ts";
import {
  type ChatCalls,
  delegating,
  refused,
  settingsRead,
  type ToolCalls,
} from "./manager-kit.ts";

test("an agent that manages its own talks to each it made, and reads its Work while it is connected", async (t) => {
  const s = await delegating(t);
  await s.calls.agents.saveTemplate({
    id: "workhand",
    title: "workhand",
    description: "The workhand.",
    base: { provider: "Agents", creatable: "working" },
    units: [],
  });
  const { agent: parent, tools: manages } = await s.parent({ templates: ["workhand", "helper"] });
  const kid = await s.made(manages, "create_workhand", { name: "Kid", purpose: "Do a part." });
  const slot = `work_${kid}`;
  /** The maker's slots to the agents it made, by kind: their Work, or their conversations. */
  const reachedBy = async (kind: "work_" | "chat_") =>
    (await s.bindingsOf(parent))
      .filter((one) => one.consumer === parent && one.slot.startsWith(kind))
      .map((one) => [one.slot, one.provider]);
  const reached = () => reachedBy("work_");
  // Reached once it is made, under its id.
  assert.deepEqual(await reached(), [[slot, kid]]);
  const work = await s.exposedTo<ToolCalls>(parent, slot);
  assert.deepEqual(
    (await work.list({})).tools.map((one) => one.name),
    ["work"],
  );
  assert.deepEqual(await work.call({ name: "work", arguments: {} }), {
    output: "The work of Kid.",
  });
  assert.match((await s.calls.skills.get({ name: "delegating" })).text, /`work_<its id>__work`/);
  // No page shows it as one of the maker's connections.
  assert.deepEqual(
    (await s.calls.agents.get({ agent: parent })).mcp.map((one) => one.slot),
    ["control"],
  );
  // One whose creatable gives it no Work isn't reached for it; every one is for its conversations.
  const plain = await s.made(manages, "create_helper", { name: "Plain", purpose: "Hold none." });
  assert.deepEqual(await reached(), [[slot, kid]]);
  const talks = [
    [`chat_${kid}`, kid],
    [`chat_${plain}`, plain],
  ];
  assert.deepEqual((await reachedBy("chat_")).sort(), talks.sort());
  // Its agents unit gone, it reaches none; back, at "own", it reaches them again.
  const control = (await s.calls.agents.get({ agent: parent })).units.find(
    (one) => one.unit === "control",
  )?.instance as string;
  await s.calls.agents.removeUnit({ agent: parent, instance: control });
  assert.deepEqual(await reached(), []);
  assert.deepEqual(await reachedBy("chat_"), []);
  const { instance } = await s.calls.agents.addUnit({
    agent: parent,
    unit: s.agentsUnit({ templates: ["workhand"], agents: "none" }),
  } as never);
  assert.deepEqual(await reached(), [], "it manages no agents");
  assert.deepEqual(await reachedBy("chat_"), []);
  await s.calls.agents.removeUnit({ agent: parent, instance });
  await s.calls.agents.addUnit({
    agent: parent,
    unit: s.agentsUnit({ templates: ["workhand"] }),
  } as never);
  assert.deepEqual(await reached(), [[slot, kid]]);
  assert.deepEqual((await reachedBy("chat_")).sort(), talks.sort());
  // Reached again when management starts, as for one made before this.
  await s.person.slots.grants.call.unexpose({ to: parent, slot });
  await s.person.slots.grants.call.unexpose({ to: parent, slot: `chat_${kid}` });
  await s.restart(() => {});
  for (let i = 0; (await reached()).length === 0 || (await reachedBy("chat_")).length < 2; i++) {
    assert.ok(i < 300, "it was never reached again");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.deepEqual(await reached(), [[slot, kid]]);
  assert.deepEqual((await reachedBy("chat_")).sort(), talks.sort());
  // While it is away, its maker doesn't reach its Work: no slot of its maker's waits for it. Its
  // conversations stay, the same binding throughout: a message to it is refused until it is back.
  const talkSince = async () =>
    (await s.bindingsOf(parent)).find((one) => one.slot === `chat_${kid}`)?.at;
  const since = await talkSince();
  s.leave(kid);
  for (let i = 0; (await reached()).length > 0; i++) {
    assert.ok(i < 300, "it was still reached");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  await assert.rejects(
    (await s.exposedTo<ChatCalls>(parent, `chat_${kid}`)).send({ text: "Still there?" }),
    { name: "NotConnected" },
  );
  // Back, it is reached again.
  await s.rejoin(kid, chat, { tools });
  for (let i = 0; (await reached()).length === 0; i++) {
    assert.ok(i < 300, "it was never reached again once back");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.equal(await talkSince(), since);
  s.leave(kid);
  for (let i = 0; (await reached()).length > 0; i++) {
    assert.ok(i < 300, "it was still reached");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  // Nor once management starts while it is away, though the Hub kept its slot.
  await s.person.slots.grants.call.expose({ provider: kid, export: "tools", to: parent, as: slot });
  assert.deepEqual(await reached(), [[slot, kid]]);
  await s.restart(() => {});
  for (let i = 0; (await reached()).length > 0; i++) {
    assert.ok(i < 300, "it was still reached after the start");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.deepEqual((await reachedBy("chat_")).sort(), talks.sort());
});

test("an agent creates, messages, reads, stops and removes an agent of its own", async (t) => {
  const s = await delegating(t);
  const { agent: parent, tools } = await s.parent({ templates: ["helper", "prefilled"] });
  assert.deepEqual(await s.names(tools), [
    "create_helper",
    "create_prefilled",
    "agent_list",
    "agent_get",
    "agent_stop",
    "agent_start",
    "agent_remove",
    "agent_add_unit",
    "agent_remove_unit",
    "template_list",
    "unit_list",
    "capability_list",
    "capability_mount",
    "capability_unmount",
  ]);
  const held = await s.calls.agents.get({ agent: parent });
  assert.deepEqual(
    held.skills.map((one) => one.name),
    ["delegating"],
  );
  const skill = (await s.calls.skills.get({ name: "delegating" })).text;
  assert.match(skill, /agents of your own/);
  // It says which of its unit's answers keeps a template out, and that its connections never do.
  for (const answer of ["Agents", "Templates", "Places", "Levels below it", "Connections"])
    assert.match(skill, new RegExp(`\\*\\*${answer}\\*\\*`));
  assert.match(skill, /Its \*\*Connections\*\* answer never keeps one out\./);

  const child = await s.made(tools, "create_helper", {
    name: "Kid",
    purpose: "Do the small part.",
  });
  const read = await s.calls.agents.get({ agent: child });
  assert.deepEqual(read.parent, { agent: parent, name: "Parent" });
  assert.equal(read.purpose, "Do the small part.");
  assert.equal(read.template, "helper");
  assert.equal((await s.calls.agents.list({})).agents.length, 2, "it is the person's too");

  const call = async (name: string, args: object) => {
    const answer = await tools.call({ name, arguments: args });
    assert.equal(answer.failed, undefined, answer.output);
    return JSON.parse(answer.output);
  };
  assert.deepEqual(
    (await call("agent_list", {})).agents.map((one: { agent: string }) => one.agent),
    [child],
  );
  // It talks to its agent from itself, through the agent's conversations exposed to it: the
  // agent knows the message is its maker's, and is told who that is. Management isn't bound to them.
  const talk = await s.exposedTo<ChatCalls>(parent, `chat_${child}`);
  assert.ok(
    !(await s.bindingsOf(child)).some(
      (b) => b.consumer === s.management.actorId && b.provider === child && b.export === "chat",
    ),
  );
  await talk.send({ text: "Please start." });
  assert.deepEqual(
    s.chats.get(child)?.map((one) => [one.with, one.text]),
    [[parent, "Please start."]],
  );
  assert.deepEqual(
    (await talk.history({})).messages.map((one) => one.text),
    ["Please start."],
  );
  assert.match(
    (await settingsRead(s.agentChannel(child))).instructions,
    new RegExp(
      `You were made by the agent "Parent" \\(${parent}\\)\\. Its messages to you say they are from ${parent}\\.`,
    ),
  );
  const got = await call("agent_get", { agent: child });
  assert.equal(got.purpose, "Do the small part.");
  await call("agent_stop", { agent: child });
  assert.equal((await s.calls.agents.get({ agent: child })).status.state, "stopped");
  await call("agent_start", { agent: child });
  assert.equal((await s.calls.agents.get({ agent: child })).status.state, "running");

  // No agent holds any part of the Hub.
  for (const agent of [parent, child])
    assert.ok(
      !(await s.bindingsOf(agent)).some((b) => b.provider === "hub" && b.consumer === agent),
    );

  await call("agent_remove", { agent: child });
  assert.ok(!(await s.openActors()).includes(child));
  assert.deepEqual((await call("agent_list", {})).agents, []);
  // One whose maker is gone isn't told of it.
  const left = await s.made(tools, "create_helper", { name: "Left", purpose: "Stay." });
  await s.calls.agents.remove({ agent: parent });
  assert.doesNotMatch((await settingsRead(s.agentChannel(left))).instructions, /You were made/);
});

test("a template's values are the defaults of what an agent fills in", async (t) => {
  const s = await delegating(t);
  const { tools } = await s.parent({ templates: ["prefilled", "locked"] });
  const offered = (await tools.list({})).tools;
  assert.ok(!offered.some((one) => one.name === "create_locked"), "it needs a secret");
  const schema = offered.find((one) => one.name === "create_prefilled")?.inputSchema as never as {
    properties: { units: { properties: { files: Record<string, never> } }; place?: unknown };
    required: string[];
  };
  assert.deepEqual(schema.required, ["name", "purpose"]);
  assert.equal(schema.properties.place, undefined);
  const form = schema.properties.units.properties.files as never as {
    properties: Record<string, { default?: unknown }>;
    required: string[];
  };
  assert.equal(form.properties.folder?.default, "/prefilled");
  assert.deepEqual(form.required, [], "it has a value already");
  assert.equal(form.properties.token, undefined, "no secret passes through an agent");

  const child = await s.made(tools, "create_prefilled", {
    name: "Mine",
    purpose: "P.",
    units: { files: { extra: true } },
  });
  assert.deepEqual(s.given.applied.at(-1)?.values, { folder: "/prefilled", extra: true });
  assert.equal(s.given.applied.at(-1)?.agent, child);
  const refusedAs = async (args: object, pattern: RegExp) => {
    const answer = await tools.call({ name: "create_prefilled", arguments: args });
    assert.equal(answer.failed, true);
    assert.match(answer.output, pattern);
  };
  await refusedAs({ name: "X", purpose: "P.", units: { files: { token: "x" } } }, /secret/);
  await refusedAs({ name: "X", purpose: "P.", units: { other: {} } }, /no unit other/);
  await refusedAs({ purpose: "P." }, /name/);
});

test("an agent reaches only what it made, and only through its unit", async (t) => {
  const s = await delegating(t);
  const one = await s.parent({ templates: ["helper"] }, undefined, "One");
  const two = await s.parent({ templates: ["helper"] }, undefined, "Two");
  const child = await s.made(one.tools, "create_helper", { name: "Kid", purpose: "P." });
  for (const name of [
    "agent_get",
    "agent_stop",
    "agent_start",
    "agent_remove",
    "agent_add_unit",
    "agent_remove_unit",
  ]) {
    const answer = await two.tools.call({
      name,
      arguments: {
        agent: child,
        text: "Hello",
        chat: "c1",
        provider: "x",
        unit: "y",
        instance: "i",
      },
    });
    assert.equal(answer.failed, true, name);
    assert.match(answer.output, /no agent/);
  }
  const output = (await two.tools.call({ name: "agent_list", arguments: {} })).output;
  assert.deepEqual(JSON.parse(output).agents, []);
  assert.equal((await one.tools.call({ name: "create_nothing", arguments: {} })).failed, true);

  // Exposing the person's own interface to an agent gives it nothing.
  const { slot } = await s.person.slots.grants.call.expose({
    provider: s.management.actorId,
    export: "agents",
    to: one.agent,
  });
  const manage = await s.exposedTo<{ list(input: object): Promise<unknown> }>(one.agent, slot);
  await assert.rejects(manage.list({}), refused("forbidden"));

  // Nor does holding its tools without the unit.
  const bare = await s.makeStack([], "Bare");
  await s.calls.agents.expose({ agent: bare, connection: s.management.actorId, as: "control" });
  const tools = await s.exposedTo<ToolCalls>(bare, "control");
  assert.deepEqual((await tools.list({})).tools, []);
  await assert.rejects(tools.call({ name: "agent_list", arguments: {} }), refused("unknown"));
});

test("an agent can't have more agents than its limit, or the home more than its cap", async (t) => {
  const s = await delegating(t);
  const { tools } = await s.parent({ templates: ["helper"], limit: 1 });
  const first = await s.made(tools, "create_helper", { name: "A", purpose: "P." });
  const twice = await tools.call({
    name: "create_helper",
    arguments: { name: "B", purpose: "P." },
  });
  assert.equal(twice.failed, true);
  assert.match(twice.output, /already have/);
  await tools.call({ name: "agent_remove", arguments: { agent: first } });
  await s.made(tools, "create_helper", { name: "C", purpose: "P." });

  // Two at once can't both take the last place.
  const roomy = await s.parent({ templates: ["helper"], limit: 1 }, undefined, "Roomy");
  const both = await Promise.all(
    ["D", "E"].map((name) =>
      roomy.tools.call({ name: "create_helper", arguments: { name, purpose: "P." } }),
    ),
  );
  assert.deepEqual(both.map((one) => one.failed === true).sort(), [false, true]);

  const free = await s.parent({ templates: ["helper"] }, undefined, "Free");
  await s.restart((kept) => {
    const agents = kept.agents as unknown as Record<string, unknown>;
    for (let i = 0; i < 24; i++)
      agents[`act_filler${i}`] = {
        provider: s.agentActor.actorId,
        creatable: "plain",
        instructions: "",
        skills: [],
      };
  });
  const capped = await free.tools.call({
    name: "create_helper",
    arguments: { name: "F", purpose: "P." },
  });
  assert.equal(capped.failed, true);
  assert.match(capped.output, /as many agents/);
});

test("a child's agents unit holds no more than its parent's, one level less deep", async (t) => {
  const s = await delegating(t);
  const flat = await s.parent({ templates: ["deputy"], depth: 1 }, undefined, "Flat");
  assert.ok(!(await s.names(flat.tools)).includes("create_deputy"), "depth 1 makes no managers");

  const { tools } = await s.parent(
    { templates: ["deputy", "helper"], limit: 2, depth: 2, access: "read", places: ["own"] },
    { access: "read" },
  );
  const deputy = await s.made(tools, "create_deputy", { name: "Deputy", purpose: "P." });
  const unit = (await s.calls.agents.get({ agent: deputy })).units.find(
    (u) => u.unit === "control",
  );
  // The template's values are brought within the parent's, whatever the template says.
  assert.deepEqual(unit?.values, {
    agents: "own",
    saveTemplates: false,
    connections: "none",
    skills: "none",
    templates: ["helper"],
    places: [],
    access: "none",
    browser: false,
    limit: 2,
    depth: 1,
  });
  const beyond = async (values: object, pattern: RegExp) => {
    const answer = await tools.call({
      name: "create_deputy",
      arguments: { name: "More", purpose: "P.", units: { control: values } },
    });
    assert.equal(answer.failed, true);
    assert.match(answer.output, pattern);
  };
  await beyond({ templates: ["worker"] }, /more templates/);
  await beyond({ limit: 3 }, /at most 2/);
  await beyond({ access: "terminal" }, /further/);
  await beyond({ browser: true }, /browser/);
  await beyond({ depth: 2 }, /can't set/);
  // At depth 1, it has no agents unit to pass on.
  const childTools = await s.exposedTo<ToolCalls>(deputy, "control");
  assert.deepEqual((await s.names(childTools)).slice(0, 2), ["create_helper", "agent_list"]);
});

test("a child shares its parent's computer only within the bounds, or goes to a listed place", async (t) => {
  const s = await delegating(t);
  const place = await s.picked();
  // A unit can't allow more than the computer beside it.
  const check = (values: object, computer: object) =>
    s.calls.agents.check({
      stack: { base: s.base, units: [s.unit("computer", computer as never), s.agentsUnit(values)] },
    } as never);
  assert.deepEqual(
    (await check({ templates: ["worker"], access: "terminal" }, { access: "files" })).problems.map(
      (p) => p.field,
    ),
    ["access"],
  );
  assert.deepEqual(
    (await check({ templates: ["worker"], browser: true }, { access: "files" })).problems.map(
      (p) => p.field,
    ),
    ["browser"],
  );

  const { agent: parent, tools } = await s.parent(
    { templates: ["worker"], places: ["own", place], access: "terminal", browser: true },
    { access: "terminal", browser: true },
  );
  const schema = (await tools.list({})).tools[0]?.inputSchema as never as {
    properties: { place: { enum: string[] }; units: { properties: object } };
    required: string[];
  };
  assert.deepEqual(schema.properties.place.enum, ["own", place]);
  assert.ok(schema.required.includes("place"));
  assert.deepEqual(schema.properties.units.properties, {}, "the computer is the place");

  const shared = await s.made(tools, "create_worker", { name: "S", purpose: "P.", place: "own" });
  const parentRead = await s.calls.agents.get({ agent: parent });
  const read = await s.calls.agents.get({ agent: shared });
  const bySlot = (agent: typeof read) =>
    Object.fromEntries(agent.mcp.map((m) => [m.slot, m.connection]));
  assert.deepEqual(bySlot(read), {
    computer: bySlot(parentRead).computer,
    browser: bySlot(parentRead).browser,
  });
  assert.deepEqual(
    read.skills.map((one) => one.name),
    ["using-it"],
  );
  assert.ok(!s.given.applied.some((one) => one.agent === shared), "no new computer is made");

  const listed = await s.made(tools, "create_worker", { name: "L", purpose: "P.", place });
  assert.deepEqual(bySlot(await s.calls.agents.get({ agent: listed })), { computer: place });
  const nowhere = await tools.call({
    name: "create_worker",
    arguments: { name: "N", purpose: "P.", place: "elsewhere" },
  });
  assert.equal(nowhere.failed, true);

  // The bound below its own reach: sharing would give more than allowed, so it isn't offered.
  const lower = await s.parent(
    { templates: ["worker"], places: ["own"], access: "files" },
    { access: "terminal" },
    "Lower",
  );
  assert.ok(!(await s.names(lower.tools)).includes("create_worker"));
  const none = await s.parent({ templates: ["worker"], places: ["own"] }, undefined, "None");
  assert.ok(!(await s.names(none.tools)).includes("create_worker"), "it has no computer");
});

test("a field no one declared is closed to an agent, and its template's value stands", async (t) => {
  const s = await delegating(t);
  await s.calls.agents.saveTemplate({
    id: "sealed",
    title: "Sealed",
    description: "",
    base: { provider: "Agents", creatable: "plain" },
    units: [{ provider: "Units", unit: "closed", values: { mode: "fixed" } }],
  });
  await s.calls.agents.saveTemplate({
    id: "unsealed",
    title: "Unsealed",
    description: "",
    base: { provider: "Agents", creatable: "plain" },
    units: [{ provider: "Units", unit: "closed" }],
  });
  const { tools } = await s.parent({ templates: ["sealed", "unsealed"] });
  const offered = (await tools.list({})).tools;
  const schema = offered.find((one) => one.name === "create_sealed")?.inputSchema as never as {
    properties: { units: { properties: object } };
  };
  assert.deepEqual(schema.properties.units.properties, {}, "nothing in it to set");
  assert.ok(
    offered.some((one) => one.name === "create_unsealed"),
    "nothing it must set",
  );
  const tried = await tools.call({
    name: "create_sealed",
    arguments: { name: "X", purpose: "P.", units: { closed: { mode: "mine" } } },
  });
  assert.equal(tried.failed, true);
  const child = await s.made(tools, "create_sealed", { name: "Y", purpose: "P." });
  assert.deepEqual(s.given.applied.find((one) => one.agent === child)?.values, { mode: "fixed" });
});

test("a template whose option can't be had now stays offered, and creating from it says why", async (t) => {
  const s = await delegating(t);
  await s.calls.agents.saveTemplate({
    id: "paused",
    title: "Paused",
    description: "",
    base: { provider: "Agents", creatable: "plain" },
    units: [{ provider: "Units", unit: "paused", values: { where: "here" } }],
  });
  const { tools } = await s.parent({ templates: ["paused"] });
  assert.ok((await tools.list({})).tools.some((one) => one.name === "create_paused"));
  const tried = await tools.call({
    name: "create_paused",
    arguments: { name: "X", purpose: "P." },
  });
  assert.equal(tried.failed, true);
  assert.match(tried.output, /Where: Here is down for now\./);
});

test("a computer shared with a child is on this machine as it was kept, before this version too", () => {
  const kept = (computer: object) =>
    reachOf(
      AgentRecord.parse({
        provider: "act_p",
        creatable: "plain",
        instructions: "",
        skills: [],
        computer: { access: "files", browser: false, connections: [], skills: [], ...computer },
      }) as never,
    ).here;
  assert.equal(kept({ here: true }), true, "kept across a restart");
  assert.equal(kept({ service: "local" }), true, "as an earlier version kept it");
  assert.equal(kept({ service: "another" }), undefined);
  assert.equal(kept({}), undefined);
});

test("a place means nothing on a template with no computer", async (t) => {
  const s = await delegating(t);
  const { tools } = await s.parent(
    { templates: ["helper"] },
    { access: "terminal", browser: true },
  );
  const answer = await tools.call({
    name: "create_helper",
    arguments: { name: "X", purpose: "P.", place: "own" },
  });
  assert.equal(answer.failed, true);
  assert.match(answer.output, /can't work there/);
});

test("a value of the wrong kind can't get past a bound", async (t) => {
  const s = await delegating(t);
  const { tools } = await s.parent({ templates: ["deputy", "helper"], limit: 2, depth: 2 });
  for (const units of [{ limit: "abc" }, { templates: "helper" }, { depth: "1" }]) {
    const answer = await tools.call({
      name: "create_deputy",
      arguments: { name: "X", purpose: "P.", units: { control: units } },
    });
    assert.equal(answer.failed, true, JSON.stringify(units));
  }
  assert.ok(JSON.parse(readFileSync(join(s.dir, "manager.json"), "utf8")));
  assert.equal((await s.calls.agents.list({})).agents.length, 1);
});

test("what a unit runs or reaches is the template's to say, never an agent's", async (t) => {
  const s = await delegating(t);
  const connection = await s.picked();
  const other = await s.picked();
  const on = { provider: "Agents", creatable: "plain" };
  const connect = (values: Record<string, string>) => [
    { provider: "Management", unit: "connection", values },
  ];
  await s.calls.agents.saveTemplate({
    id: "connected",
    title: "Connected",
    description: "",
    base: on,
    units: connect({ connection, slot: "search" }),
  });
  await s.calls.agents.saveTemplate({
    id: "unfilled",
    title: "Unfilled",
    description: "",
    base: on,
    units: connect({ slot: "search" }),
  });
  const { tools } = await s.parent({ templates: ["connected", "unfilled"] });
  const offered = (await tools.list({})).tools;
  assert.ok(!offered.some((one) => one.name === "create_unfilled"));
  const schema = offered.find((one) => one.name === "create_connected")?.inputSchema as never as {
    properties: { units: { properties: object } };
  };
  assert.deepEqual(schema.properties.units.properties, {});
  const changed = await tools.call({
    name: "create_connected",
    arguments: { name: "X", purpose: "P.", units: { connection: { connection: other } } },
  });
  assert.equal(changed.failed, true);
  const child = await s.made(tools, "create_connected", { name: "Y", purpose: "P." });
  assert.equal((await s.calls.agents.get({ agent: child })).mcp[0]?.connection, connection);
});

test("a computer no longer held can't be shared", async (t) => {
  const s = await delegating(t);
  const top = await s.parent(
    { templates: ["deputy", "worker"], places: ["own"], access: "read", depth: 2 },
    { access: "read" },
  );
  await s.calls.agents.saveTemplate({
    id: "deputy",
    title: "Deputy",
    description: "",
    base: { provider: "Agents", creatable: "plain" },
    units: [
      { provider: "Units", unit: "computer", values: { access: "read" } },
      {
        provider: "Management",
        unit: "control",
        values: { templates: ["worker"], places: ["own"], access: "read" },
      },
    ],
  });
  const child = await s.made(top.tools, "create_deputy", {
    name: "Deputy",
    purpose: "P.",
    place: "own",
  });
  const tools = await s.exposedTo<ToolCalls>(child, "control");
  assert.ok((await s.names(tools)).includes("create_worker"));
  await s.calls.agents.removeUnit({ agent: child, instance: "slot:computer" });
  assert.ok(!(await s.names(tools)).includes("create_worker"), "it has nothing left to share");
});

test("an agent's own computer with the person's screen or browser is shared with one it makes without those: its terminal and files only", async (t) => {
  const s = await delegating(t);
  for (const held of [{ screen: "on" }, { ownBrowser: "yours" }]) {
    const { agent: parent, tools } = await s.parent(
      {
        templates: ["worker"],
        places: ["own", "new"],
        access: "terminal",
        browser: "ownBrowser" in held,
      },
      { kind: "this", access: "terminal", ...held },
      `Holds ${Object.keys(held)[0]}`,
    );
    const schema = (await tools.list({})).tools[0]?.inputSchema as never as {
      properties: {
        place: { enum: string[] };
        units: { properties: { computer: { properties: Record<string, unknown> } } };
      };
    };
    assert.deepEqual(schema.properties.place.enum, ["own", "new"], JSON.stringify(held));
    // The person's browser is a browser for the bounds: a new computer may then have its own.
    assert.equal(
      "browser" in schema.properties.units.properties.computer.properties,
      "ownBrowser" in held,
      JSON.stringify(held),
    );
    // Made on its own computer, the child gets what the maker's terminal and files reach.
    const child = await s.made(tools, "create_worker", { name: "W", purpose: "P.", place: "own" });
    const mine = (await s.calls.agents.get({ agent: parent })).mcp.map((one) => one.slot).sort();
    const theirs = (await s.calls.agents.get({ agent: child })).mcp.map((one) => one.slot);
    assert.ok(
      mine.some((slot) => slot === "screen" || slot === "browser"),
      JSON.stringify(mine),
    );
    assert.deepEqual(theirs, ["computer"], JSON.stringify(held));
    await s.calls.agents.remove({ agent: child });
  }
  // Without either, its own computer can be shared, within the bounds.
  const { tools } = await s.parent(
    { templates: ["worker"], places: ["own", "new"], access: "terminal" },
    { kind: "this", access: "terminal", screen: "off", ownBrowser: "none" },
    "Holds neither",
  );
  const schema = (await tools.list({})).tools[0]?.inputSchema as never as {
    properties: { place: { enum: string[] } };
  };
  assert.deepEqual(schema.properties.place.enum, ["own", "new"]);
});

test("a new computer is a container on its parent's machine, and within its bounds", async (t) => {
  const s = await delegating(t);
  const { agent: parent, tools } = await s.parent(
    { templates: ["worker"], places: ["new"], access: "files", browser: false },
    { kind: "this", access: "terminal", browser: true },
  );
  const schema = (await tools.list({})).tools[0]?.inputSchema as never as {
    properties: {
      place: { enum: string[] };
      units: { properties: { computer: { properties: Record<string, { enum?: string[] }> } } };
    };
  };
  assert.deepEqual(schema.properties.place.enum, ["new"]);
  const form = schema.properties.units.properties.computer.properties;
  assert.deepEqual(Object.keys(form), ["access"], "no computer, folder or browser to choose");
  assert.deepEqual(form.access?.enum, ["none", "read", "files"]);

  const child = await s.made(tools, "create_worker", { name: "N", purpose: "P.", place: "new" });
  const applied = s.given.applied.find((one) => one.agent === child);
  // The template says terminal, and the bound brings it down.
  assert.deepEqual(applied?.values, {
    kind: "new",
    made: "container",
    access: "files",
    browser: false,
  });
  const own = (await s.calls.agents.get({ agent: parent })).mcp[0]?.connection;
  assert.notEqual((await s.calls.agents.get({ agent: child })).mcp[0]?.connection, own);

  const beyond = async (computer: object, pattern: RegExp) => {
    const answer = await tools.call({
      name: "create_worker",
      arguments: { name: "X", purpose: "P.", place: "new", units: { computer } },
    });
    assert.equal(answer.failed, true);
    assert.match(answer.output, pattern);
  };
  await beyond({ access: "terminal" }, /options/);
  await beyond({ browser: true }, /browser/);
  await beyond({ made: "remote" }, /no field made/);
  await beyond({ workspace: "/etc" }, /no field workspace/);

  // Its computer as it is now, not as it was when the unit was filled in.
  const parentUnits = (await s.calls.agents.get({ agent: parent })).units;
  const computer = parentUnits.find((one) => one.unit === "computer");
  await s.calls.agents.removeUnit({ agent: parent, instance: computer?.instance as string });
  await s.calls.agents.addUnit({
    agent: parent,
    unit: s.unit("computer", { kind: "new", made: "container", access: "read" }),
  } as never);
  await beyond({ access: "files" }, /options/);
  const lowered = (await tools.list({})).tools[0]?.inputSchema as never as {
    properties: {
      units: { properties: { computer: { properties: Record<string, { enum?: string[] }> } } };
    };
  };
  assert.deepEqual(lowered.properties.units.properties.computer.properties.access?.enum, [
    "none",
    "read",
  ]);

  // Only on this machine: the token for a service elsewhere can't pass through an agent.
  const away = await s.parent(
    { templates: ["worker"], places: ["new"], access: "files" },
    { kind: "new", made: "remote", access: "terminal" },
    "Away",
  );
  assert.ok(!(await s.names(away.tools)).includes("create_worker"));
});

test("a child is offered a new computer only where the Computer unit makes one, whether its parent's record names this computer or not", async (t) => {
  const s = await delegating(t);
  const bound = { templates: ["worker"], places: ["own", "new"], access: "terminal" };
  const placesOf = async (tools: ToolCalls) => {
    const schema = (await tools.list({})).tools[0]?.inputSchema as never as {
      properties: { place: { enum: string[] } };
    };
    return schema.properties.place.enum;
  };
  // Where a provider that makes is there, the unit asks which computer. One made then names this
  // computer; one with none named is on this computer too, as one made where none makes is.
  const named = await s.parent(bound, { kind: "this", access: "terminal" }, "Named");
  const unnamed = await s.parent(bound, { access: "terminal" }, "Unnamed");
  for (const [who, parent] of Object.entries({ named, unnamed })) {
    assert.deepEqual(await placesOf(parent.tools), ["own", "new"], who);
    const child = await s.made(parent.tools, "create_worker", {
      name: `New of ${who}`,
      purpose: "P.",
      place: "new",
    });
    const applied = s.given.applied.find((one) => one.agent === child)?.values as {
      kind?: unknown;
      made?: unknown;
    };
    assert.equal(applied?.kind, "new", who);
    assert.equal(applied?.made, "container", who);
  }
  // Where the unit asks which computer but no container can be made, as on a Mac with the AgentOrg
  // app or while the provider can't make one, a new one would be refused: it isn't offered.
  for (const container of ["none", "greyed"] as const) {
    s.script.container = container;
    for (const [who, parent] of Object.entries({ named, unnamed }))
      assert.deepEqual(await placesOf(parent.tools), ["own"], `${who}, ${container}`);
  }
  s.script.container = undefined;
  // Where none makes, the unit states this computer and has no new one: no agent is offered it,
  // whatever its record says, and one asked for anyway is refused as a place it can't work.
  s.script.stated = true;
  const stated = await s.parent(bound, { access: "terminal" }, "Stated");
  for (const [who, parent] of Object.entries({ named, unnamed, stated })) {
    assert.deepEqual(await placesOf(parent.tools), ["own"], who);
    const answer = await parent.tools.call({
      name: "create_worker",
      arguments: { name: `Refused of ${who}`, purpose: "P.", place: "new" },
    });
    assert.equal(answer.failed, true, who);
    assert.match(answer.output, /It can't work there\./, who);
    // Its own computer is shared as before.
    await s.made(parent.tools, "create_worker", {
      name: `Own of ${who}`,
      purpose: "P.",
      place: "own",
    });
  }
});
