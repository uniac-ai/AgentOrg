// Making and removing an agent: a stack made, bound and recorded, a failure at any step undone,
// what the agent is given at its settings, and the agent removed.
import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { PERSON } from "@agentorg/hub";
import { agentProvider, chat } from "@agentorg/interfaces";
import { defineInterface, method, Refused } from "@agentorg/sdk";
import { connect } from "@agentorg/sdk/client";
import { z } from "zod";
import {
  agents2Caller,
  MODELS,
  readSkill,
  refused,
  SKILL,
  settingsRead,
  setup,
  type ToolsCalls,
  until,
} from "./manager-kit.ts";

test("a provider counts once it has exposed its export to management", async (t) => {
  const s = await setup(t);
  const { providers } = await s.calls.agents.providers({});
  assert.deepEqual(providers, [{ provider: s.agentActor.actorId, name: "Agents" }]);
  const { creatables } = await s.calls.agents.creatable({});
  assert.deepEqual(
    creatables.map((c) => [c.id, c.provider]),
    [
      ["plain", s.agentActor.actorId],
      ["asking", s.agentActor.actorId],
      ["working", s.agentActor.actorId],
    ],
  );
  const mcp = await s.calls.connections.providers({});
  assert.deepEqual(
    mcp.providers.map((p) => [p.provider, p.name, p.kinds.map((k) => k.kind)]),
    [[s.unitsActor.actorId, "Units", ["stand-in", "url"]]],
  );
  // Un-exposed, it is gone: the Hub's binding was the only record.
  const { bindings } = await s.person.slots.bindings.call.list({ actor: s.management.actorId });
  const slot = bindings.find((b) => b.provider === s.agentActor.actorId)?.slot as string;
  await s.person.slots.grants.call.unexpose({ to: s.management.actorId, slot });
  for (let i = 0; (await s.calls.agents.providers({})).providers.length > 0; i++) {
    assert.ok(i < 300);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
});

test("an agent that comes back offering its chats in another shape keeps the person's slot to them", async (t) => {
  const s = await setup(t);
  const agent = await s.makeFull(await s.picked());
  const reached = async () =>
    (await s.bindingsOf(PERSON)).filter((b) => b.provider === agent && b.export === "chat");
  /** The person's exposures of the agent's chats in the audit: made once, never again. */
  const exposed = () =>
    s.hub.state
      .audit(0, 10_000)
      .entries.filter((entry) => entry.kind === "expose" && entry.details.provider === agent)
      .length;
  const [before] = await reached();
  assert.ok(before);
  const made = exposed();
  // The person's slot was made by expose, so it follows the chats' new shape: nothing is dropped.
  const reshaped = defineInterface({
    name: "chat",
    major: 1,
    kind: "rpc",
    methods: { ...chat.methods, more: method({ input: z.object({}), output: z.object({}) }) },
    events: chat.events,
  });
  await s.rejoin(agent, reshaped);
  // The same binding, under the name it had, so what the person's pages keep by slot still holds,
  // and whole: the person's slot took the chats' new shape.
  assert.deepEqual(
    (await reached()).map((b) => [b.slot, b.at, b.mismatched]),
    [[before.slot, before.at, undefined]],
  );
  assert.equal(exposed(), made, "nothing made again");

  // And when the agent came back while management was away, as it does when the app starts.
  await s.restart(async () => {
    await s.rejoin(agent, chat);
  });
  assert.deepEqual(
    (await reached()).map((b) => [b.slot, b.at, b.mismatched]),
    [[before.slot, before.at, undefined]],
  );
  assert.equal(exposed(), made, "nothing made again");
});

test("a stack is made, bound, exposed and recorded, with its chat to the person", async (t) => {
  const s = await setup(t);
  const search = await s.picked();
  const agent = await s.makeFull(search);
  assert.deepEqual(s.given.applied.at(-1), {
    unit: "files",
    values: { folder: "/work" },
    secrets: {},
    needs: {},
    agent,
  });

  const read = await s.calls.agents.get({ agent });
  assert.equal(read.name, "Fay");
  assert.equal(read.provider, s.agentActor.actorId);
  assert.equal(read.creatable, "plain");
  assert.equal(read.instructions, "Be plain.");
  assert.deepEqual(read.status, { state: "running" });
  const files = read.units.find((one) => one.unit === "files");
  assert.deepEqual(read.skills, [
    { name: "notes", description: "The notes skill.", instance: files?.instance },
  ]);
  assert.deepEqual(files?.values, { folder: "/work" });
  assert.equal(files?.status.state, "connected");
  const bySlot = Object.fromEntries(read.mcp.map((m) => [m.slot, m]));
  assert.equal(bySlot.search?.connection, search);
  assert.equal(bySlot.search?.origin?.madeFor, undefined, "picked, so it isn't the agent's");
  assert.equal(bySlot.search?.instance, undefined, "the person's own: no unit gave it");
  assert.equal(bySlot.files?.origin?.madeFor, agent);
  assert.equal(bySlot.files?.origin?.madeBy, s.callerActor.actorId);
  assert.equal(bySlot.files?.origin?.kind, "files");
  assert.equal(bySlot.files?.origin?.target, "a stand-in server");
  assert.equal(bySlot.files?.instance, files?.instance);
  assert.deepEqual(bySlot.files?.status, { state: "connected", tools: [{ name: "read" }] });
  // The connection picked is the person's own, no unit of the stack.
  assert.deepEqual(
    read.units.map((one) => one.unit),
    ["files"],
  );
  // What a unit made goes with the unit.
  await assert.rejects(
    s.calls.connections.remove({ connection: bySlot.files?.connection as string }),
    refused("state"),
  );

  assert.ok((await s.bindingsOf(PERSON)).some((b) => b.provider === agent && b.export === "chat"));
  const held = await s.bindingsOf(agent);
  assert.ok(held.some((b) => b.slot === "settings" && b.provider === s.management.actorId));

  // The record is what only management knows: no status, no exposure of a connection.
  const kept = JSON.parse(readFileSync(join(s.dir, "manager.json"), "utf8"));
  assert.deepEqual(
    { ...kept.agents[agent], units: kept.agents[agent].units.length },
    {
      provider: s.agentActor.actorId,
      creatable: "plain",
      instructions: "Be plain.",
      skills: ["notes"],
      units: 1,
      capabilities: [],
      mounted: [],
      chat: "chat",
    },
  );
  assert.equal(kept.agents[agent].units[0].values.folder, "/work");
  assert.deepEqual(readdirSync(join(s.dir, "skills", "notes")).sort(), ["SKILL.md", "more"]);
  assert.equal(statSync(s.dir).mode & 0o777, 0o700);

  await s.calls.agents.stop({ agent });
  assert.deepEqual((await s.calls.agents.list({})).agents[0]?.status, { state: "stopped" });
  await s.calls.agents.start({ agent });
  assert.deepEqual((await s.calls.agents.list({})).agents[0]?.status, { state: "running" });
  // Its model is its provider's to tell and to keep: management passes both on.
  assert.deepEqual(await s.calls.agents.models({ agent }), { models: MODELS });
  await s.calls.agents.setModel({ agent, model: "large" });
  assert.deepEqual(await s.calls.agents.models({ agent }), { models: MODELS, current: "large" });
  await assert.rejects(s.calls.agents.setModel({ agent, model: "none" }), refused("unknown"));
  await s.calls.agents.setModel({ agent });
  assert.equal((await s.calls.agents.models({ agent })).current, undefined);
  await assert.rejects(s.calls.agents.models({ agent: "act_none" }), refused("unknown"));
  // A provider that can't answer shows its agent as down; nothing was stored to go stale.
  s.script.fail = "agent.status";
  assert.equal((await s.calls.agents.list({})).agents[0]?.status.state, "down");
});

const FAILURES: [string, (s: Awaited<ReturnType<typeof setup>>) => void][] = [
  ["the provider making the agent", (s) => (s.script.fail = "agent")],
  ["exposing its skill tools at settings", (s) => (s.script.declaresSettings = true)],
  ["giving its provider what is mounted on it", (s) => (s.script.fail = "mounted")],
  ["reading a skill's file", (s) => (s.script.fail = "skill")],
  ["applying the unit", (s) => (s.script.fail = "apply")],
  ["the unit making other connections than it said", (s) => (s.script.wrongSlot = "other")],
  ["exposing a connection", (s) => (s.script.noTools = true)],
  ["exposing its chat", (s) => (s.script.chat = "nothing")],
];
for (const [step, arrange] of FAILURES)
  test(`a failure at ${step} leaves nothing behind`, async (t) => {
    const s = await setup(t);
    const search = await s.picked();
    const actors = await s.openActors();
    const records = readFileSync(join(s.dir, "manager.json"), "utf8");
    arrange(s);
    await assert.rejects(s.makeFull(search));
    assert.deepEqual(await s.openActors(), actors, "every Actor it made is closed");
    assert.deepEqual((await s.calls.agents.list({})).agents, []);
    assert.deepEqual(
      (await s.calls.connections.list({})).connections.map((c) => c.connection),
      [search],
    );
    assert.deepEqual((await s.calls.skills.list({})).skills, []);
    assert.equal(readFileSync(join(s.dir, "manager.json"), "utf8"), records);
    assert.deepEqual(readdirSync(join(s.dir, "skills")), [], "no skill, no scrap of one");
    assert.ok(!(await s.bindingsOf(PERSON)).some((b) => b.export === "chat"));
  });

test("mid-creation the agent can't be seen or saved, and its settings are already bound", async (t) => {
  // The list is read from inside the creation, which it waits for at most this long.
  const s = await setup(t, { listWaitMs: 100 });
  await s.calls.skills.add({ files: { "SKILL.md": SKILL("other") } });
  const { agent: bystander } = await s.calls.agents.create({
    stack: { base: s.base, units: [] },
    name: "Bystander",
  });
  const search = await s.picked();
  let listed: string[] | undefined;
  let settingsBound = false;
  s.script.during = async () => {
    delete s.script.during;
    listed = (await s.calls.agents.list({})).agents.map((a) => a.agent);
    // Something else that saves, while the creation is under way.
    await s.calls.agents.expose({ agent: bystander, skill: "other" });
    const making = (await s.openActors()).filter((a) => a !== bystander);
    for (const actor of making)
      if ((await s.bindingsOf(actor)).some((b) => b.consumer === actor && b.slot === "settings"))
        settingsBound = true;
  };
  s.script.fail = "apply";
  await assert.rejects(s.makeFull(search));
  assert.deepEqual(listed, [bystander]);
  assert.equal(settingsBound, true);
  const kept = JSON.parse(readFileSync(join(s.dir, "manager.json"), "utf8"));
  assert.deepEqual(Object.keys(kept.agents), [bystander]);
});

test("undoing closes the agent even when its provider won't remove it", async (t) => {
  const s = await setup(t);
  const search = await s.picked();
  const actors = await s.openActors();
  s.script.fail = "apply";
  s.script.alsoFail = "agent.remove";
  await assert.rejects(s.makeFull(search));
  assert.deepEqual(await s.openActors(), actors);
});

test("a skill that calls itself something else is refused before the one of that name is touched", async (t) => {
  const s = await setup(t);
  await s.calls.skills.add({ files: { "SKILL.md": SKILL("precious", "Keep me.") } });
  const search = await s.picked();
  s.script.skillName = "precious";
  await assert.rejects(s.makeFull(search), refused("invalid"));
  assert.match((await s.calls.skills.get({ name: "precious" })).text, /Keep me/);
});

test("a skill an undone creation added stays if another agent was given it meanwhile", async (t) => {
  const s = await setup(t);
  const { agent: other } = await s.calls.agents.create({
    stack: { base: s.base, units: [] },
    name: "Other",
  });
  // The skill arrives with the first unit; the second is where it fails.
  s.script.during = async () => {
    s.script.during = async () => {
      delete s.script.during;
      await s.calls.agents.expose({ agent: other, skill: "notes" });
      throw new Refused("failed", "On cue.");
    };
  };
  await assert.rejects(s.makeStack([s.unit("files", { folder: "/a" }), s.unit("machine")]));
  assert.deepEqual((await s.calls.skills.get({ name: "notes" })).agents, [other]);
});

test("a connection or agent whose provider has gone can still be removed", async (t) => {
  const s = await setup(t);
  const connection = await s.picked();
  const agent = await s.makeFull(connection);
  for (const provider of [s.unitsActor.actorId, s.agentActor.actorId]) {
    const { bindings } = await s.person.slots.bindings.call.list({ actor: s.management.actorId });
    const slot = bindings.find((b) => b.provider === provider)?.slot as string;
    await s.person.slots.grants.call.unexpose({ to: s.management.actorId, slot });
  }
  await new Promise((resolve) => setTimeout(resolve, 200));
  await s.calls.agents.remove({ agent });
  await s.calls.connections.remove({ connection });
  const open = await s.openActors();
  assert.ok(!open.includes(agent) && !open.includes(connection));
  assert.deepEqual((await s.calls.connections.list({})).connections, []);
});

test("what can't be made refuses before anything is made", async (t) => {
  const s = await setup(t);
  const actors = await s.openActors();
  await assert.rejects(s.makeFull("act_nothing"), refused("invalid"));
  await assert.rejects(s.makeStack([s.unit("files")]), refused("invalid"));
  await assert.rejects(
    s.makeStack([{ provider: s.unitsActor.actorId, unit: "nothing" }]),
    refused("invalid"),
  );
  assert.deepEqual(await s.openActors(), actors);
  await assert.rejects(
    s.calls.agents.create({
      stack: { base: { ...s.base, creatable: "nothing" }, units: [] },
      name: "X",
    }),
    refused("unknown"),
  );
  await assert.rejects(
    s.calls.agents.create({
      stack: { base: { ...s.base, provider: "act_x" }, units: [] },
      name: "X",
    }),
    refused("unknown"),
  );
});

test("a unit's skill whose name is here keeps the one here, and survives a failure", async (t) => {
  const s = await setup(t);
  await s.calls.skills.add({ files: { "SKILL.md": SKILL("notes", "The person's own.") } });
  const search = await s.picked();
  s.script.fail = "apply";
  await assert.rejects(s.makeFull(search));
  assert.match((await s.calls.skills.get({ name: "notes" })).text, /person's own/);
  delete s.script.fail;
  const agent = await s.makeFull(search);
  assert.match((await s.calls.skills.get({ name: "notes" })).text, /person's own/);
  assert.deepEqual((await s.calls.skills.get({ name: "notes" })).agents, [agent]);
});

/** Management's one skill tool, as an agent's model is offered it. */
const SKILL_TOOL = {
  name: "skill",
  description: "Read a skill: its SKILL.md, or with path a file in its folder.",
  inputSchema: {
    type: "object",
    properties: {
      name: { type: "string", description: "The skill's name, as your instructions list it." },
      path: { type: "string", description: "A file in the skill's folder, relative to it." },
    },
    required: ["name"],
    additionalProperties: false,
  },
};

test("an agent is given only its own list, with what each skill always says, and reads only the skills exposed to it, through the tools at its settings", async (t) => {
  const s = await setup(t);
  const make = async (name: string) =>
    (await s.calls.agents.create({ stack: { base: s.base, units: [] }, name })).agent;
  const [a, b] = [await make("A"), await make("B")];
  const [one, other] = [s.agentChannel(a), s.agentChannel(b)];
  const [reads, otherReads] = [
    await s.exposedTo<ToolsCalls>(a, "settings"),
    await s.exposedTo<ToolsCalls>(b, "settings"),
  ];
  // With no skill exposed to it, its tool isn't listed.
  assert.deepEqual(await reads.list({}), { tools: [] });
  await s.calls.skills.add({
    files: {
      "SKILL.md": SKILL("secret-sauce"),
      "ALWAYS.md": "\n  Taste first.  \n",
      "more/deep.md": "Deep.",
    },
  });
  const toOther = s.listed(b);
  await s.calls.agents.expose({ agent: a, skill: "secret-sauce" });

  // What it is told and its skills are management's own roots, naming no provider.
  assert.deepEqual(await one.slots.settings.call.get({}), {
    mounted: [
      { mounted: "instructions", capability: "instructions", arguments: { text: "Be plain." } },
      {
        mounted: "skills",
        capability: "skills",
        arguments: {
          skills: [
            {
              name: "secret-sauce",
              description: "The secret-sauce skill.",
              always: "Taste first.",
            },
          ],
        },
      },
    ],
  });
  assert.deepEqual((await settingsRead(other)).skills, []);
  assert.deepEqual(await reads.list({}), { tools: [SKILL_TOOL] });
  assert.deepEqual(await otherReads.list({}), { tools: [] });
  assert.match((await readSkill(reads, { name: "secret-sauce" })).output, /Use it well/);
  assert.deepEqual(await readSkill(reads, { name: "secret-sauce", path: "more/deep.md" }), {
    output: "Deep.",
  });
  await assert.rejects(readSkill(otherReads, { name: "secret-sauce" }), refused("unknown"));
  await assert.rejects(
    readSkill(reads, { name: "secret-sauce", path: "nothing.md" }),
    refused("unknown"),
  );
  await assert.rejects(readSkill(reads, { name: "Secret Sauce" }), refused("invalid"));
  await assert.rejects(reads.call({ name: "other", arguments: {} }), refused("unknown"));
  // Replacing it gives those who have it what it always says now, cut to 2,000 characters;
  // removing it takes it off them.
  await s.calls.skills.add({
    files: { "SKILL.md": SKILL("secret-sauce", "Better."), "ALWAYS.md": "t".repeat(2_001) },
  });
  assert.equal((await settingsRead(one)).skills[0]?.always, "t".repeat(2_000));
  assert.match((await readSkill(reads, { name: "secret-sauce" })).output, /Better/);
  await s.calls.skills.remove({ name: "secret-sauce" });
  assert.deepEqual((await settingsRead(one)).skills, []);
  assert.deepEqual(await reads.list({}), { tools: [] });
  assert.equal(s.listed(b), toOther);
});

test("an agent has management's skill tools at its settings from when it is made, and again when management starts and when the agent is back, should they have gone", async (t) => {
  const s = await setup(t);
  const agent = await s.makeStack([], "Reader");
  const at = async () =>
    (await s.bindingsOf(agent))
      .filter((b) => b.consumer === agent && b.slot === "settings")
      .map((b) => `${b.provider} ${b.export} ${b.interface}`);
  const exposed = [`${s.management.actorId} skillTools tools@1`];
  assert.deepEqual(await at(), exposed);
  await s.person.slots.grants.call.unexpose({ to: agent, slot: "settings" });
  assert.deepEqual(await at(), []);
  await s.restart(() => {});
  await until(async () => (await at()).length > 0);
  assert.deepEqual(await at(), exposed);
  await s.person.slots.grants.call.unexpose({ to: agent, slot: "settings" });
  await s.rejoin(agent, chat);
  await until(async () => (await at()).length > 0);
  assert.deepEqual(await at(), exposed);
});

test("an agent's provider is given what is mounted on it: once it is made, when that changes, when the provider comes back, and when management starts again", async (t) => {
  const s = await setup(t);
  const make = async (name: string) =>
    (await s.calls.agents.create({ stack: { base: s.base, units: [] }, name })).agent;
  const [a, b] = [await make("A"), await make("B")];
  const last = (lists: { agent: string; mounted: unknown[] }[], agent: string) =>
    lists.findLast((one) => one.agent === agent)?.mounted;
  // Given when it is made, and when that changes.
  assert.deepEqual(last(s.given.lists, a), [
    { mounted: "instructions", capability: "instructions", arguments: { text: "Be plain." } },
    { mounted: "skills", capability: "skills", arguments: { skills: [] } },
  ]);
  await s.calls.skills.add({ files: { "SKILL.md": SKILL("notes") } });
  await s.calls.agents.expose({ agent: a, skill: "notes" });
  assert.match(JSON.stringify(last(s.given.lists, a)), /The notes skill/);
  const was = new Map([a, b].map((agent) => [agent, last(s.given.lists, agent)]));
  const answered = async (agent: string) => was.get(agent);

  // The provider leaves and comes back holding nothing: each of its agents is given its list.
  await s.leaveAgents();
  const back: { agent: string; mounted: unknown[] }[] = [];
  const provider = await connect({
    hubUrl: s.hubUrl,
    actorId: s.agentActor.actorId,
    credential: s.agentActor.credential as string,
    exports: { provider: agentProvider },
    start(ctx) {
      ctx.exports.provider.implement({
        mounted: (input: (typeof back)[number]) => {
          back.push(input);
          return {};
        },
      } as never);
    },
  });
  t.after(() => provider.close());
  const each = async () => {
    await until(() => [a, b].every((agent) => last(back, agent)));
    for (const agent of [a, b]) assert.deepEqual(last(back, agent), await answered(agent));
  };
  await each();
  // Management starts again: each is given its list again.
  back.length = 0;
  await s.restart(() => {});
  await each();
});

test("an agent's list its provider didn't take is given again once the provider may take it, with nothing more mounted on the agent", async (t) => {
  const s = await setup(t);
  const make = async (name: string) =>
    (await s.calls.agents.create({ stack: { base: s.base, units: [] }, name })).agent;
  const [a, b] = [await make("A"), await make("B")];
  const given = (agent: string, skill: string) =>
    JSON.stringify(s.given.lists.findLast((one) => one.agent === agent)?.mounted ?? []).includes(
      `The ${skill} skill.`,
    );
  /**
   * A skill is exposed to A while its provider, connected and exposed to management, takes no
   * list: A's provider is left without its newest list, and it then takes lists again.
   */
  const untaken = async (skill: string) => {
    await s.calls.skills.add({ files: { "SKILL.md": SKILL(skill) } });
    s.script.fail = "mounted";
    await s.calls.agents.expose({ agent: a, skill });
    delete s.script.fail;
    assert.equal(given(a, skill), false);
  };

  // Its provider answers the person reading the agents: it is given A's list.
  await untaken("first");
  await s.calls.agents.list({});
  await until(() => given(a, "first"));

  // Its provider takes another agent's list: it is given A's too.
  await untaken("second");
  await s.calls.agents.expose({ agent: b, skill: "second" });
  assert.ok(given(b, "second"));
  await until(() => given(a, "second"));

  // Another Actor comes on the Hub, nothing to do with A or its provider: A's list is given.
  await untaken("third");
  const other = s.hub.state.createActor(PERSON, { name: "Other" });
  const client = await connect({
    hubUrl: s.hubUrl,
    actorId: other.actorId,
    credential: other.credential as string,
  });
  t.after(() => client.close());
  await until(() => given(a, "third"));
});

test("removing an agent takes its units last first, and leaves what it was given", async (t) => {
  const s = await setup(t);
  const search = await s.picked();
  const agent = await s.makeStack([
    s.unit("machine"),
    s.unit("terminal"),
    s.own("connection", { connection: search, slot: "search" }),
  ]);
  const read = await s.calls.agents.get({ agent });
  const made = read.mcp.find((m) => m.slot === "terminal")?.connection as string;
  assert.deepEqual(s.given.applied.at(-1)?.needs, { computer: "computer-handle" });
  const [computer, terminal] = read.units.filter((one) => one.provider === s.unitsActor.actorId);
  assert.deepEqual(terminal?.needs, { computer: computer?.instance });
  // A unit another needs can't go, and the one that needs it can.
  await assert.rejects(
    s.calls.agents.removeUnit({ agent, instance: computer?.instance as string }),
    refused("state"),
  );

  await s.calls.agents.remove({ agent });
  assert.equal(s.given.removed.length, 3);
  assert.equal(s.given.removed[2], agent, "the base goes last");
  const open = await s.openActors();
  assert.ok(!open.includes(agent) && !open.includes(made) && open.includes(search));
  assert.deepEqual((await s.calls.agents.list({})).agents, []);
  assert.deepEqual(
    (await s.calls.connections.list({})).connections.map((c) => c.connection),
    [search],
  );
  await assert.rejects(s.calls.agents.get({ agent }), refused("unknown"));
  assert.ok(!(await s.bindingsOf(PERSON)).some((b) => b.provider === agent));
});

test("a unit that can't go leaves the agent to be tried again", async (t) => {
  const s = await setup(t);
  const agent = await s.makeStack([s.unit("machine"), s.unit("terminal")]);
  s.script.fail = "unit.remove";
  await assert.rejects(s.calls.agents.remove({ agent }));
  assert.equal((await s.calls.agents.get({ agent })).units.length, 2);
  delete s.script.fail;
  await s.calls.agents.remove({ agent });
  assert.deepEqual((await s.calls.agents.list({})).agents, []);
});

test("an agent is told what it's for", async (t) => {
  const s = await setup(t);
  const { agent } = await s.calls.agents.create({
    stack: { base: s.base, units: [] },
    name: "Pat",
    purpose: "Keeps the docs tidy.",
  });
  assert.equal((await s.calls.agents.get({ agent })).purpose, "Keeps the docs tidy.");
  assert.equal((await s.calls.agents.get({ agent })).instructions, "Be plain.");
  assert.equal((await s.calls.agents.list({})).agents[0]?.purpose, "Keeps the docs tidy.");
  const channel = s.agentChannel(agent);
  await until(() => channel.slots.settings.bound);
  assert.equal(
    (await settingsRead(channel)).instructions,
    "Be plain.\n\nWhat you are for: Keeps the docs tidy.",
  );
});

test("an agent keeps the avatar it was made with, and one made without has none", async (t) => {
  const s = await setup(t);
  const two = await agents2Caller(s, t);
  const avatar = "v1.round-f7e3cf.dot-2a2530.waves-5b3a2c.specs-2a2530";
  const stack = { base: s.base, units: [] };
  const { agent } = await s.calls.agents.create({ stack, name: "Pat", avatar });
  const plain = await s.makeStack([], "Sam");
  const { agent: empty } = await two.create({ name: "Kim", avatar });
  const { agent: bare } = await two.create({ name: "Lee" });
  const avatars = { [agent]: avatar, [plain]: undefined, [empty]: avatar, [bare]: undefined };
  // Listed and read as it was given, on both; none is no key at all.
  const kept = async (calls: Pick<typeof s.calls.agents | typeof two, "list" | "get">) => {
    const listed = (await calls.list({})).agents;
    assert.deepEqual(Object.fromEntries(listed.map((one) => [one.agent, one.avatar])), avatars);
    for (const [id, given] of Object.entries(avatars)) {
      const read = await calls.get({ agent: id });
      assert.equal(read.avatar, given);
      assert.equal("avatar" in read, given !== undefined);
      assert.equal("avatar" in (listed.find((one) => one.agent === id) ?? {}), given !== undefined);
    }
  };
  await kept(s.calls.agents);
  await kept(two);
  // One that breaks its bound is refused, and nothing is made.
  for (const not of ["a".repeat(513), "Round", "v1 round", ""]) {
    await assert.rejects(
      s.calls.agents.create({ stack, name: "No", avatar: not }),
      refused("invalid"),
    );
    await assert.rejects(two.create({ name: "No", avatar: not }), refused("invalid"));
  }
  assert.equal((await s.calls.agents.list({})).agents.length, 4);
  // Its record holds it, and a record with none still reads after a restart.
  await s.restart((records) => {
    const { agents } = records as unknown as { agents: Record<string, { avatar?: string }> };
    assert.equal(agents[agent]?.avatar, avatar);
    assert.ok(!("avatar" in (agents[plain] ?? {})));
  });
  await kept(s.calls.agents);
});
