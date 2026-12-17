// First run on a fresh home: the programs made once, the first Assistant with its computer, and
// the agents list as the page reads it while agents are made.
import assert from "node:assert/strict";
import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { Computer } from "@agentorg/computer-sdk";
import { openHub } from "@agentorg/coordinator";
import { startGateway } from "@agentorg/gateway";
import { PERSON } from "@agentorg/hub";
import { unitProvider } from "@agentorg/interfaces";
import { Refused } from "@agentorg/sdk";
import { connect } from "@agentorg/sdk/client";
import { completed, fakeOpenAI } from "chatgpt/fake-openai";
import { type App, startApp } from "../src/index.ts";
import { startPrograms } from "../src/programs.ts";
import {
  type Binding,
  chatOf,
  createAssistant,
  newFolder,
  open,
  type Person,
  personOf,
  startService,
  until,
} from "./programs-kit.ts";

const wiring = async (person: Person, actor: string) =>
  (await person.call<{ bindings: Binding[] }>("bindings", "list", { actor })).bindings
    .filter((b) => b.consumer === actor)
    .map((b) => `${b.slot} ${b.provider}.${b.export}`)
    .sort();

test("first run makes the programs once, connected to each other, with no installer", async (t) => {
  const s = await open(t);
  const { person, ran, app } = await s.start();
  const { chatgpt, placement, executor, mcp, computer, management } = ran as NonNullable<
    typeof ran
  >;
  for (const id of [chatgpt, placement, executor, mcp, computer, management])
    assert.ok(id && app.hub.connected(id));
  assert.deepEqual(await wiring(person, executor as string), [`model ${chatgpt}.session`]);
  const routes = await wiring(person, placement);
  assert.equal(routes.length, 2);
  for (const name of ["execution", "capabilities"])
    assert(routes.some((line) => line.endsWith(` ${executor}.${name}`)));
  assert.deepEqual(await wiring(person, mcp as string), ["actors hub.actors"]);
  const person_ = await wiring(person, "person");
  for (const expected of [
    `login ${chatgpt}.login`,
    `agents ${management}.agents`,
    `placement ${placement}.placement`,
    `connections ${management}.connections`,
    `skills ${management}.skills`,
  ])
    assert.ok(person_.includes(expected), expected);
  assert.ok(!person_.some((line) => line.startsWith("installer ") || line.startsWith("store ")));
  const { actors } = await person.call<{ actors: { name: string; state: string }[] }>(
    "actors",
    "list",
  );
  assert.ok(!actors.some((actor) => actor.name === "Installer"));
  // Each provider is connected by exposing its export to management.
  assert.equal(
    (await person.call<{ providers: unknown[] }>("agents", "providers")).providers.length,
    1,
  );
  assert.equal(
    (await person.call<{ providers: unknown[] }>("connections", "providers")).providers.length,
    1,
  );
  // Each credential is the person's to keep: readable only by this user.
  for (const name of ["chatgpt", "placement", "executor", "mcp", "management"]) {
    const { mode } = statSync(join(s.home, "programs", `${name}.identity`));
    assert.equal(mode & 0o777, 0o600);
  }

  await s.stop();
  const again = await s.start();
  assert.deepEqual(
    [
      again.ran?.chatgpt,
      again.ran?.placement,
      again.ran?.executor,
      again.ran?.mcp,
      again.ran?.management,
    ],
    [chatgpt, placement, executor, mcp, management],
  );
  assert.equal(
    (await again.person.call<{ providers: unknown[] }>("agents", "providers")).providers.length,
    1,
  );
});

/** What the first Assistant's file under the home's programs says. */
type FirstFile = {
  made?: boolean;
  agent?: string;
  switched?: boolean;
  computer?: string;
  at?: string;
};
/** What the first Assistant's file says once `done` holds of it: by default, once it says `made`. */
async function firstMade(home: string, done = (read: FirstFile) => read.made !== undefined) {
  const file = join(home, "programs", "assistant.json");
  for (const end = Date.now() + 60_000; Date.now() < end; ) {
    try {
      const read = JSON.parse(readFileSync(file, "utf8")) as FirstFile;
      if (done(read)) return read;
    } catch {}
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(
    `The first Assistant's file never said what was waited for: ${existsSync(file) ? readFileSync(file, "utf8") : "no file"}`,
  );
}
/** The file as it says it, but when. */
const kept = ({ at: _, ...rest }: FirstFile) => rest;
/** AgentOrg Mac's parts, as its service says: which are on. */
async function partsOn(service: { apiUrl: string; apiKey: string }) {
  const { capabilities } = (await (
    await fetch(`${service.apiUrl}/v1/setup`, {
      headers: { Authorization: `Bearer ${service.apiKey}` },
    })
  ).json()) as { capabilities: { capability: string; on: boolean }[] };
  return Object.fromEntries(capabilities.map((one) => [one.capability, one.on]));
}
/** Switch a part of AgentOrg Mac's service off, as the person can. */
const switchOff = (service: { apiUrl: string; apiKey: string }, part: string) =>
  fetch(`${service.apiUrl}/v1/setup/${part}`, {
    method: "PUT",
    headers: { Authorization: `Bearer ${service.apiKey}`, "Content-Type": "application/json" },
    body: JSON.stringify({ on: false }),
  });
const ALL_ON = { terminal: true, files: true, screen: true, browser: false };
const ALL_OFF = { terminal: false, files: false, screen: false, browser: false };
const WITHOUT_YET =
  "First run: the Assistant is made without its computer, since AgentOrg's Mac app doesn't answer yet; its computer is added when it does.";
const ADDED = "First run: the Assistant's computer is added.";
const CONTROL_KEPT =
  "First run: the Assistant's own agents keep the computer access its AgentOrg control was made with, none; to let them use its computer, take AgentOrg control off it and put it back.";
/** What the first run said of the Assistant and the Mac's parts. */
const firstLines = (said: string[]) => said.filter((line) => line.startsWith("First run: "));
type Got = {
  units: { unit: string; values: Record<string, unknown> }[];
  skills: { name: string }[];
  capabilities: { id: string; plugins?: { name: string }[] }[];
};
type AgentsListed = { agents: { agent: string; name: string; status: { state: string } }[] };
/** A first start's options for a home whose AgentOrg Mac keeps its record in `root`'s `mac`. */
const onAMac = (root: string, macRecord: string | null = join(root, "mac")) => ({
  dataFolder: join(root, "unused"),
  webUrl: "http://127.0.0.1:9/mcp",
  agentsFolder: join(root, "Agents"),
  macRecord,
});
/** The first Assistant's units, by name, and that it runs. */
async function madeWith(person: Person, agent: string) {
  const { agents } = await person.call<AgentsListed>("agents", "list");
  assert.deepEqual(
    agents.map((one) => [one.agent, one.name, one.status.state]),
    [[agent, "Assistant", "running"]],
  );
  const read = await person.call<Got>("agents", "get", { agent });
  return { read, units: read.units.map((one) => one.unit) };
}
/**
 * Its AgentOrg control unit's values, as the first Assistant is given them: its agents' computers
 * can do what its own can, `access`, which is none where it has none.
 */
function controlGiven(read: Got, access: string) {
  const control = read.units.find((one) => one.unit === "control");
  const { agents, templates, places, browser, ...rest } = control?.values ?? {};
  assert.deepEqual(
    { agents, templates, places, access: rest.access, browser },
    { agents: "own", templates: ["assistant"], places: ["own"], access, browser: false },
  );
  assert.equal(read.units.find((one) => one.unit === "web")?.values.service, "exa");
  // It holds memory: the capability, with its part inside the agent to load.
  assert.deepEqual(
    read.capabilities.find((one) => one.id === "memory")?.plugins?.map((one) => one.name),
    ["memory"],
  );
  assert.ok(read.skills.some((one) => one.name === "delegating"));
}
/**
 * Its computer: this one, with commands, the screen when it can be had, and the person's browser,
 * which can't be had here, not asked. Which computer isn't asked either.
 */
function computerGiven(read: Got, said: string[], without: string) {
  const computer = read.units.find((one) => one.unit === "computer");
  assert.deepEqual(
    { ...computer?.values, screen: undefined },
    { access: "terminal", screen: undefined },
  );
  // Here the screen can't be had (no driver), and the log says so. A screen that can't be had
  // isn't asked, so no answer for it is kept.
  const withoutScreen = said.filter((line) => line.startsWith(without));
  assert.equal(computer?.values.screen, withoutScreen.length ? undefined : "on");
}

test("a fresh home's first start makes the Assistant at once while AgentOrg Mac doesn't answer, and adds its computer once it comes, with its parts switched on, and never again", async (t) => {
  const root = newFolder("agentorg-first-");
  const said: string[] = [];
  const s = await open(t, onAMac(root), undefined, {
    assistant: true,
    log: (line) => said.push(line),
  });
  const { person } = await s.start();
  // No AgentOrg Mac yet: the Assistant is made with all but its computer, and the app waits for it.
  const first = await firstMade(s.home);
  const agent = first.agent as string;
  assert.deepEqual(kept(first), { made: true, agent, computer: "waiting" });
  const before = await madeWith(person, agent);
  assert.deepEqual(before.units, ["web", "control", "memory"]);
  controlGiven(before.read, "none");
  assert.deepEqual(firstLines(said), [WITHOUT_YET]);

  const reached = await startService(t, join(root, "mac"), ["--lend"]);
  const added = await firstMade(s.home, (read) => read.computer !== "waiting");
  assert.deepEqual(kept(added), { made: true, agent, switched: true, computer: "added" });
  // Its parts were switched on, all but the person's own browser.
  assert.deepEqual(await partsOn(reached), ALL_ON);
  const after = await madeWith(person, agent);
  assert.deepEqual(after.units, ["web", "control", "memory", "computer"]);
  computerGiven(
    after.read,
    said,
    "First run: the Assistant's computer is added without the screen: ",
  );
  // Nothing else of it changes: its own agents' computer access stays none, and the log says how
  // to raise it.
  controlGiven(after.read, "none");
  assert.equal(said.filter((line) => line === ADDED).length, 1);
  assert.equal(said.filter((line) => line === CONTROL_KEPT).length, 1);
  assert.deepEqual(
    said.filter((line) => line.includes("couldn't")),
    [],
  );
  assert.ok(
    existsSync(join(root, "Agents", "Assistant")),
    "its work happens in a folder named for it",
  );
  assert.equal((await Computer.list(reached)).length, 1);

  // Added once: a part switched off stays off at the next start, and no other computer comes.
  await switchOff(reached, "screen");
  await s.stop();
  said.length = 0;
  const again = await s.start();
  assert.deepEqual(await firstMade(s.home), added);
  assert.deepEqual((await madeWith(again.person, agent)).units, [
    "web",
    "control",
    "memory",
    "computer",
  ]);
  assert.equal((await partsOn(reached)).screen, false);
  assert.equal((await Computer.list(reached)).length, 1);
  assert.deepEqual(firstLines(said), []);
});

test("a fresh home's first start, with AgentOrg Mac answering, makes the Assistant with its computer, its parts switched on, and never again", async (t) => {
  const root = newFolder("agentorg-first-");
  // AgentOrg Mac's service, which starts with its parts off, there before the app.
  const reached = await startService(t, join(root, "mac"), ["--lend"]);
  const said: string[] = [];
  const s = await open(t, onAMac(root), undefined, {
    assistant: true,
    log: (line) => said.push(line),
  });
  const { person } = await s.start();
  const first = await firstMade(s.home);
  const agent = first.agent as string;
  assert.deepEqual(kept(first), { switched: true, made: true, agent });
  assert.deepEqual(await partsOn(reached), ALL_ON);
  // This computer, with commands, the screen when it can be had, the web, its own agents, and
  // memory, all at once.
  const { read, units } = await madeWith(person, agent);
  assert.deepEqual(units, ["computer", "web", "control", "memory"]);
  computerGiven(read, said, "First run: the Assistant was made without the screen: ");
  controlGiven(read, "terminal");
  assert.ok(
    existsSync(join(root, "Agents", "Assistant")),
    "its work happens in a folder named for it",
  );
  assert.deepEqual(
    said.filter((line) => line.includes("couldn't") || line === WITHOUT_YET),
    [],
  );

  // Made once: removed, and a part switched off, neither comes back at the next start.
  await person.call("agents", "remove", { agent });
  await switchOff(reached, "screen");
  await s.stop();
  const again = await s.start();
  assert.deepEqual((await again.person.call<AgentsListed>("agents", "list")).agents, []);
  assert.equal((await partsOn(reached)).screen, false);
});

test("a fresh home's first start on a machine with no AgentOrg Mac makes the Assistant at once without a computer, and gives it none of a service the person runs", async (t) => {
  const root = newFolder("agentorg-first-");
  const options = onAMac(root, null);
  // A service the person runs, there before the app: it is theirs to give.
  const theirs = await startService(t, options.dataFolder);
  const said: string[] = [];
  const s = await open(t, options, undefined, { assistant: true, log: (line) => said.push(line) });
  const { person } = await s.start();
  const first = await firstMade(s.home);
  const agent = first.agent as string;
  assert.deepEqual(kept(first), { made: true, agent });
  const { read, units } = await madeWith(person, agent);
  assert.deepEqual(units, ["web", "control", "memory"]);
  controlGiven(read, "none");
  assert.deepEqual(firstLines(said), [
    "First run: the Assistant is made without a computer: this machine has no AgentOrg Mac app to give it one. A computer can be added to it on the page.",
  ]);
  assert.equal((await Computer.list(theirs)).length, 0);
  // Nothing more at the next start.
  await s.stop();
  said.length = 0;
  const again = await s.start();
  assert.deepEqual(await firstMade(s.home), first);
  assert.deepEqual((await madeWith(again.person, agent)).units, ["web", "control", "memory"]);
  assert.deepEqual(firstLines(said), []);
});

test("a first Assistant removed before AgentOrg Mac answers is given no computer, and the Mac's parts stay off", async (t) => {
  const root = newFolder("agentorg-first-");
  const said: string[] = [];
  const s = await open(t, onAMac(root), undefined, {
    assistant: true,
    log: (line) => said.push(line),
  });
  const { person } = await s.start();
  const first = await firstMade(s.home);
  const agent = first.agent as string;
  await person.call("agents", "remove", { agent });
  const reached = await startService(t, join(root, "mac"), ["--lend"]);
  const marked = await firstMade(s.home, (read) => read.computer !== "waiting");
  assert.deepEqual(kept(marked), { made: true, agent, computer: "not added" });
  assert.deepEqual(firstLines(said), [
    WITHOUT_YET,
    "First run: the Assistant's computer isn't added: it is gone.",
  ]);
  assert.deepEqual((await person.call<AgentsListed>("agents", "list")).agents, []);
  assert.deepEqual(await partsOn(reached), ALL_OFF);
  assert.equal((await Computer.list(reached)).length, 0);
});

test("a home that has agents gets no first Assistant, and its parts stay off once AgentOrg Mac comes", async (t) => {
  const root = newFolder("agentorg-first-");
  const s = await open(t, onAMac(root), undefined, { assistant: true });
  // An agent of the person's own, made at a start that gives no first Assistant.
  const mine = await createAssistant((await s.start(false)).person, "Mine");
  await s.stop();
  const { person } = await s.start();
  const marked = await firstMade(s.home);
  assert.deepEqual(kept(marked), { made: false });
  const reached = await startService(t, join(root, "mac"), ["--lend"]);
  assert.deepEqual(
    (await person.call<AgentsListed>("agents", "list")).agents.map((one) => one.agent),
    [mine],
  );
  assert.deepEqual(await partsOn(reached), ALL_OFF);
});

test("a home whose person makes an agent while the first run waits for AgentOrg Mac gets no first Assistant", async (t) => {
  const root = newFolder("agentorg-first-");
  const home = newFolder("agentorg-programs-");
  // The first run's own look at the agents, before and after its wait: the person's agent is made
  // once the first look has found none, and the second waits for it.
  let looks = 0;
  let looked = () => {};
  const firstLook = new Promise<void>((done) => {
    looked = done;
  });
  let made = () => {};
  const personMade = new Promise<void>((done) => {
    made = done;
  });
  const app = await startGateway({
    home,
    ...(await openHub({ home })),
    defaultPort: 0,
    version: "0.0.0-test",
    startPrograms: (side, given) =>
      startPrograms(
        {
          async call(slot, method, input) {
            if (slot !== "agents" || method !== "list") return side.call(slot, method, input);
            if (++looks > 1) await personMade;
            const listed = await side.call(slot, method, input);
            looked();
            return listed;
          },
        },
        { ...given, log: () => {}, computer: { path: "", ...onAMac(root) }, assistant: true },
      ),
  });
  const person = personOf(app, home);
  t.after(async () => {
    await person.close();
    await app.close();
  });
  await firstLook;
  const mine = await createAssistant(person, "Mine");
  made();
  assert.deepEqual(kept(await firstMade(home)), { made: false });
  assert.equal(looks, 2);
  assert.deepEqual(
    (await person.call<AgentsListed>("agents", "list")).agents.map((one) => one.agent),
    [mine],
  );
});

test("a turn of the first Assistant's under way as its computer is added goes on to its answer", async (t) => {
  const root = newFolder("agentorg-first-");
  // The stand-in model: the turn's first request is answered only once let go.
  const fake = await fakeOpenAI();
  let asked = 0;
  let letGo = () => {};
  const held = new Promise<void>((done) => {
    letGo = done;
  });
  const s = await open(
    t,
    onAMac(root),
    async (request) => {
      if (!request.url.endsWith("/responses")) return fake.handle(request);
      if (++asked === 1) await held;
      return fake.handle(request);
    },
    { assistant: true },
  );
  const { person } = await s.start();
  const { authorizeUrl } = await person.call<{ authorizeUrl: string }>("login", "start", {
    redirectUri: "http://127.0.0.1:4321/oauth/chatgpt",
  });
  await person.call("login", "complete", { callbackUrl: await fake.authorize(authorizeUrl) });
  const first = await firstMade(s.home);
  const agent = first.agent as string;
  assert.equal(first.computer, "waiting");
  const slot = await chatOf(person, agent);
  // It answers by sending, which answers all its turn took.
  fake.script({
    events: [
      completed([
        {
          type: "function_call",
          call_id: "s1",
          name: "send",
          arguments: '{"message":1,"text":"Done."}',
        },
      ]),
    ],
  });
  await person.call(slot, "send", { text: "a long one" });
  await until(() => asked === 1, "the model to be asked");

  // The computer is added while the turn's request is under way.
  await startService(t, join(root, "mac"), ["--lend"]);
  assert.equal((await firstMade(s.home, (read) => read.computer !== "waiting")).computer, "added");
  assert.deepEqual((await madeWith(person, agent)).units, ["web", "control", "memory", "computer"]);
  // The turn wasn't cut or begun again: it still waits on its one request.
  assert.equal(asked, 1);
  assert.equal((await person.call<{ state: string }>(slot, "state")).state, "working");

  letGo();
  const texts = async () =>
    (await person.call<{ messages: { text: string }[] }>(slot, "history", {})).messages.map(
      (message) => message.text,
    );
  await until(
    async () => (await person.call<{ state: string }>(slot, "state")).state === "idle",
    "the turn to end",
  );
  assert.deepEqual(await texts(), ["a long one", "Done."]);
  // Asked once more after its reply, which called nothing: its turn ended there.
  assert.equal(asked, 2);
});

/**
 * The page's list of agents, as it reads it: again on each of the Hub's `actors` `changed`. Each
 * read is kept with the Actor its event named, and lists the agents' ids, or none if refused.
 */
async function readsAsThePage(person: Person) {
  const reads: { actor: string; listed: Promise<string[] | undefined> }[] = [];
  const sub = await person.subscribe("actors", "changed");
  person.hear((reply) => {
    if (reply.sub !== sub || !reply.payload) return;
    reads.push({
      actor: (reply.payload as { actor: string }).actor,
      listed: person.call<AgentsListed>("agents", "list").then(
        ({ agents: listed }) => listed.map((one) => one.agent),
        () => undefined,
      ),
    });
  });
  return reads;
}
/** The base the person's Create makes an agent from. */
async function assistantBase(person: Person) {
  const { creatables } = await person.call<{ creatables: { provider: string; id: string }[] }>(
    "agents",
    "creatable",
  );
  const [assistant] = creatables as [{ provider: string; id: string }];
  return { provider: assistant.provider, creatable: assistant.id };
}
/**
 * A unit provider of the test's own, exposed to management: its one unit runs `step` as it is
 * applied, which can hold the creation or fail it.
 */
async function heldUnit(t: test.TestContext, app: App, person: Person, management: string) {
  const made = app.hub.state.createActor(PERSON, { name: "Held", bindings: [] });
  const held = { step: async () => {}, unit: { provider: made.actorId, unit: "held", values: {} } };
  const joined = await connect({
    hubUrl: app.hubUrl,
    actorId: made.actorId,
    credential: made.credential as string,
    exports: { provider: unitProvider },
    start(ctx) {
      ctx.exports.provider.implement({
        units: () => ({
          units: [
            {
              id: "held",
              title: "Held",
              description: "Applied once the test lets it.",
              form: [],
              needs: [],
              gives: { slots: [], skills: [], results: [] },
            },
          ],
        }),
        skill: () => {
          throw new Refused("unknown", "It has no skills.");
        },
        check: () => ({ problems: [] }),
        async apply() {
          await held.step();
          return { instance: "held-1", connections: [], results: [] };
        },
        status: () => ({ state: "connected" as const, connections: [] }),
        live: () => {
          throw new Refused("unknown", "Nothing of it opens live.");
        },
        remove: () => ({}),
      });
    },
  });
  t.after(() => joined.close());
  await person.call("grants", "expose", {
    provider: made.actorId,
    export: "provider",
    to: management,
  });
  await until(
    async () =>
      (
        await person.call<{ units: { id: string; provider: string }[] }>("agents", "units")
      ).units.some((one) => one.provider === made.actorId),
    "management to offer the held unit",
  );
  return held;
}

test("each read of the agents the Hub's actors event causes while an agent is made, as the page reads, lists it", async (t) => {
  const s = await open(t);
  const { person } = await s.start();
  const reads = await readsAsThePage(person);
  const from = reads.length;
  const agent = await createAssistant(person, "Newcomer");
  // Its events are the creation's own: each read one causes comes after the creation began.
  const caused = reads.slice(from).filter((one) => one.actor === agent);
  assert.ok(caused.length >= 2, `the agent made and connected: ${caused.length} events`);
  for (const [n, one] of caused.entries())
    assert.ok((await one.listed)?.includes(agent), `the read caused by event ${n + 1}`);
});

test("a creation that fails is never listed by a read its events cause, and the list still answers", async (t) => {
  const s = await open(t);
  const { person, app, ran } = await s.start();
  const held = await heldUnit(t, app, person, ran?.management as string);
  held.step = async () => {
    throw new Refused("failed", "On cue.");
  };
  const reads = await readsAsThePage(person);
  const from = reads.length;
  await assert.rejects(
    person.call("agents", "create", {
      stack: { base: await assistantBase(person), units: [held.unit] },
      name: "Undone",
    }),
  );
  const caused = reads.slice(from);
  const made = new Set(caused.map((one) => one.actor));
  assert.ok(made.size >= 1, "the creation's Actor was made");
  for (const one of caused) {
    const listed = await one.listed;
    assert.ok(listed, "the list answers");
    assert.ok(!listed.some((agent) => made.has(agent)), "the undone agent is listed");
  }
  assert.deepEqual((await person.call<AgentsListed>("agents", "list")).agents, []);
});

test("a first Assistant made with the page open is listed by each read its events cause", async (t) => {
  const home = newFolder("agentorg-programs-");
  const app = await startApp({
    home,
    defaultPort: 0,
    firstRun: {
      log: () => {},
      computer: { path: "", ...onAMac(newFolder("agentorg-first-"), null) },
      assistant: true,
    },
  });
  const person = personOf(app, home);
  t.after(async () => {
    await person.close();
    await app.close();
  });
  // Subscribed as the app starts, before the Assistant is made.
  const reads = await readsAsThePage(person);
  const agent = (await firstMade(home)).agent as string;
  const from = reads.findIndex((one) => one.actor === agent);
  assert.ok(from >= 0, "an event about the Assistant was heard");
  // From its Actor's first event on, each is the creation's, or comes after it.
  const caused = reads.slice(from);
  assert.ok(caused.length >= 2, `${caused.length} events`);
  for (const [n, one] of caused.entries())
    assert.ok((await one.listed)?.includes(agent), `the read caused by event ${n + 1}`);
});

/** How long `agents list` waits for a creation in the test that holds one past it. */
const LIST_WAIT_MS = 300;

test("a creation held past the bound: agents list answers at the bound without it, and lists it once it is made", async (t) => {
  const home = newFolder("agentorg-programs-");
  const app = await startGateway({
    home,
    ...(await openHub({ home })),
    defaultPort: 0,
    version: "0.0.0-test",
    startPrograms: (side, given) =>
      startPrograms(side, {
        ...given,
        log: () => {},
        computer: { path: "" },
        assistant: false,
        listWaitMs: LIST_WAIT_MS,
      }),
  });
  const person = personOf(app, home);
  t.after(async () => {
    await person.close();
    await app.close();
  });
  const ran = await app.firstRun;
  const held = await heldUnit(t, app, person, ran?.management as string);
  let release = () => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let applying = () => {};
  const applied = new Promise<void>((resolve) => {
    applying = resolve;
  });
  held.step = async () => {
    applying();
    await gate;
  };
  const reads = await readsAsThePage(person);
  const from = reads.length;
  let ended = false;
  const making = person
    .call<{ agent: string }>("agents", "create", {
      stack: { base: await assistantBase(person), units: [held.unit] },
      name: "Held",
    })
    .finally(() => {
      ended = true;
    });
  // Its Actor is made and connected by now, and its creation held.
  await applied;
  const asked = Date.now();
  const { agents: listed } = await person.call<AgentsListed>("agents", "list");
  const waited = Date.now() - asked;
  assert.equal(ended, false, "the creation is still held");
  assert.ok(waited >= LIST_WAIT_MS - 5, `answered after ${waited} ms`);
  const made = new Set(reads.slice(from).map((one) => one.actor));
  assert.ok(made.size >= 1, "the creation's Actor was made");
  assert.ok(!listed.some((one) => made.has(one.agent)), "listed while held");
  // The reads its events caused answered the same, at the bound.
  for (const one of reads.slice(from)) {
    const read = await one.listed;
    assert.ok(read, "the list answers");
    assert.ok(!read.some((agent) => made.has(agent)), "listed while held");
  }
  release();
  const { agent } = await making;
  assert.ok(made.has(agent));
  assert.ok(
    (await person.call<AgentsListed>("agents", "list")).agents.some((one) => one.agent === agent),
  );
});
