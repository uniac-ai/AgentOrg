// The programs on a home made before: an agent made and reached across a restart, a home an
// upgrade left, and a message sent as early as an agent's chat takes it.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { startAgents } from "@agentorg/agent-provider";
import {
  hubBinding,
  openHub,
  programKit,
  registerComputer,
  startPlacement,
} from "@agentorg/coordinator";
import { startGateway } from "@agentorg/gateway";
import { HubState, PERSON } from "@agentorg/hub";
import {
  creation,
  ROOTS_MAX,
  SettingsRoot,
  SKILL_FILE_MAX,
  SkillName,
  SkillPath,
} from "@agentorg/interfaces";
import { defineInterface, describeInterface, event, method } from "@agentorg/sdk";
import { completed, fakeOpenAI, type Script } from "chatgpt/fake-openai";
import { z } from "zod";
import { type App, startApp } from "../src/index.ts";
import { startPrograms } from "../src/programs.ts";
import {
  chatOf,
  chatSlot,
  createAssistant,
  newFolder,
  open,
  type Person,
  personOf,
  until,
} from "./programs-kit.ts";

test("an agent is made through agents, and the person reaches its chat, across a restart", async (t) => {
  const s = await open(t);
  let { person } = await s.start();
  const agent = await createAssistant(person, "Scout");
  const slot = await chatSlot(person, agent);
  assert.ok(slot);
  await until(
    () =>
      person.call(slot, "list").then(
        () => true,
        () => false,
      ),
    "the chat to be exposed",
  );
  assert.deepEqual(await person.call(slot, "list"), { conversations: [], more: false });

  // Its events reach the person too; with no sign-in, the chat is told to have that problem.
  const sub = await person.subscribe(slot, "chat");
  await person.call(slot, "send", { text: "hello" });
  type Told = { with?: string; problem?: { code: string } } | undefined;
  await until(
    () =>
      person.heard.some(
        (reply) => reply.sub === sub && (reply.payload as Told)?.problem?.code === "not_signed_in",
      ),
    "the chat to be told it has no sign-in",
  );
  const { messages } = await person.call<{ messages: { text: string }[] }>(slot, "history", {});
  assert.deepEqual(
    messages.map((message) => message.text),
    ["hello"],
  );

  await s.stop();
  ({ person } = await s.start());
  await until(
    () =>
      person.call(slot, "history", {}).then(
        () => true,
        () => false,
      ),
    "the chat to be back",
  );
  assert.deepEqual(
    (await person.call<{ messages: { text: string }[] }>(slot, "history", {})).messages.map(
      (message) => message.text,
    ),
    ["hello"],
  );
  // The person's one conversation with the agent, found by who they are.
  assert.deepEqual(
    (
      await person.call<{ conversations: { with: string; latest?: { text: string } }[] }>(
        slot,
        "list",
      )
    ).conversations.map((one) => [one.with, one.latest?.text]),
    [["person", "hello"]],
  );
  assert.equal(
    (await person.call<{ agents: { name: string }[] }>("agents", "list")).agents[0]?.name,
    "Scout",
  );
});

const grantsTo = (app: App, provider: string, to: string) =>
  app.hub.state
    .bindings(to)
    .filter((b) => b.consumer === to && b.provider === provider && b.exposed);

for (const removed of ["detach", "execution", "capabilities"]) {
  test(`restarting the combined app respects the owner's executor change (${removed})`, async (t) => {
    const s = await open(t);
    const { app, person, ran } = await s.start();
    assert(ran?.executor);
    const { placement, executor } = ran;
    const agent = await createAssistant(person, "Scout");
    const routes = (app: App) => grantsTo(app, executor, placement);
    assert.equal(routes(app).length, 2);
    if (removed === "detach") await person.call("placement", "detach", { executor });
    else {
      const grant = routes(app).find((b) => b.export === removed);
      assert(grant);
      await person.call("grants", "unexpose", { to: placement, slot: grant.slot });
    }
    await until(() => !app.hub.connected(agent), "the assignment to end");
    const retained = routes(app);
    await s.stop();

    const again = await s.start(true);
    assert.equal(again.ran?.executor, executor);
    assert.equal(again.ran?.placement, placement);
    assert.deepEqual(routes(again.app), retained);
    assert.deepEqual(await again.person.call("placement", "list"), {
      executors: removed === "detach" ? [] : [{ executor, connected: false }],
      assignments: [{ agent, executor, stopped: false, active: false }],
    });
    assert(!again.app.hub.connected(agent));
    assert.deepEqual(await again.person.call("agents", "creatable"), { creatables: [] });

    await again.person.call("placement", "register", { executor });
    assert.equal(routes(again.app).length, 2);
    assert(again.app.hub.connected(agent));
    await s.stop();

    const back = await s.start(true);
    await until(async () => {
      const { assignments } = await back.person.call<{ assignments: { active: boolean }[] }>(
        "placement",
        "list",
      );
      return assignments.some((a) => a.active);
    }, "the registered executor to resume the agent");
    assert(back.app.hub.connected(agent));
    assert.deepEqual(await back.person.call("placement", "list"), {
      executors: [{ executor, connected: true }],
      assignments: [{ agent, executor, stopped: false, active: true }],
    });
  });
}

test("a returning executor without its model leaves management available", async (t) => {
  const s = await open(t);
  const { app, person, ran } = await s.start();
  assert(ran?.executor && ran.management);
  const agent = await createAssistant(person, "Scout");
  app.hub.state.unbind(PERSON, ran.executor, "model");
  await s.stop();

  const again = await s.start(true);
  assert.equal(again.ran?.management, ran.management);
  assert.equal(again.ran?.executor, ran.executor);
  assert(!again.app.hub.connected(agent));
  assert.deepEqual(await again.person.call("agents", "creatable"), { creatables: [] });
  await assert.rejects(again.person.call("placement", "register", { executor: ran.executor }), {
    code: "unavailable",
  });
});

test("saved provider identities with interrupted first registrations need the owner's grants", async (t) => {
  const s = await open(t);
  const app = await startGateway({
    home: s.home,
    ...(await openHub({ home: s.home })),
    defaultPort: 0,
    version: "0.0.0-test",
    async startPrograms(person, given) {
      const root = join(s.home, "programs");
      mkdirSync(root);
      const kit = programKit(person, { ...given, root, log: () => {} });
      const { executor } = await startAgents(kit);
      const placement = await startPlacement(kit, given.hub);
      const computer = await kit.identity("computer", "Computers", [hubBinding("actors")]);
      return {
        executor,
        placement: placement.id,
        computer: computer.actorId,
        async close() {
          for (const close of kit.closers) await close();
        },
      };
    },
  });
  const before = await app.firstRun;
  await app.close();
  assert(before?.executor);
  const { person, ran, app: again } = await s.start();
  assert(ran?.management);
  assert.equal(ran?.executor, before.executor);
  assert.equal(ran?.placement, before.placement);
  assert.equal(ran.computer, before.computer);
  assert.equal(grantsTo(again, before.computer, ran.management).length, 0);
  assert.deepEqual(await person.call("agents", "creatable"), { creatables: [] });
  await person.call("placement", "register", { executor: before.executor });
  assert.equal(grantsTo(again, before.computer, ran.management).length, 0);
  registerComputer(again.hub, before.computer, ran.management);
  assert.equal(grantsTo(again, before.computer, ran.management).length, 2);
  assert(await createAssistant(person, "Scout"));
});

for (const removed of ["provider", "capabilities", "both"]) {
  test(`restarting the combined app respects withdrawn computer grants (${removed})`, async (t) => {
    const s = await open(t);
    const { app, person, ran } = await s.start();
    assert(ran?.computer && ran.management);
    const { computer, management } = ran;
    const grants = (app: App) => grantsTo(app, computer, management);
    assert.equal(grants(app).length, 2);
    for (const grant of grants(app))
      if (removed === "both" || grant.export === removed)
        await person.call("grants", "unexpose", { to: management, slot: grant.slot });
    const retained = grants(app);
    await s.stop();

    // A waiting first Assistant would switch on the computer as soon as it answers.
    const root = newFolder("agentorg-revoked-");
    const mac = await macStandIn(t, root);
    const file = join(s.home, "programs", "assistant.json");
    const waiting = JSON.stringify({ made: true, agent: "act_stand_in", computer: "waiting" });
    writeFileSync(file, waiting);
    let added = 0;
    const again = await firstStart(
      s.home,
      root,
      mac.record,
      () => {},
      (slot, method) => {
        if (slot !== "agents") return;
        if (method === "list") return Promise.resolve({ agents: [{ agent: "act_stand_in" }] });
        if (method === "get") return Promise.resolve({ units: [] });
        if (method === "addUnit") {
          added++;
          return Promise.resolve({});
        }
      },
    );
    const owner = personOf(again, s.home);
    try {
      const back = await again.firstRun;
      assert.equal(back?.computer, computer);
      assert.equal(back?.management, management);
      assert.deepEqual(grants(again), retained);
      assert(await createAssistant(owner, "Scout"));
    } finally {
      await owner.close();
      await again.close();
    }
    assert.deepEqual([mac.count("PUT /v1/setup/"), added], [0, 0]);
    assert.equal(readFileSync(file, "utf8"), waiting);

    const explicit = await s.start();
    assert(explicit.ran?.management);
    registerComputer(explicit.app.hub, computer, explicit.ran.management);
    assert.equal(grants(explicit.app).length, 2);
  });
}

test("on a home whose providers are no longer exposed to management, as after an upgrade, management's first answer has its agents' provider", async (t) => {
  const s = await open(t);
  const { person, ran } = await s.start();
  const management = ran?.management as string;
  const agent = await createAssistant(person, "Scout");
  await s.stop();
  // What the Hub drops as a provider's export changes its contract: each provider's exposures to
  // management.
  const hub = HubState.open(s.home);
  try {
    const gone = hub
      .bindings(management)
      .filter(
        (b) =>
          b.consumer === management &&
          b.exposed &&
          (b.export === "provider" || b.export === "capabilities"),
      );
    assert.equal(gone.filter((b) => b.export === "provider").length, 3);
    for (const b of gone) hub.unexpose(PERSON, management, b.slot);
  } finally {
    hub.close();
  }

  // Each exposure to management takes a moment, as a busy Hub's may: management, started before
  // them, would be up that long without its providers. It is asked from the start until it answers.
  const app = await startGateway({
    home: s.home,
    ...(await openHub({ home: s.home })),
    defaultPort: 0,
    version: "0.0.0-test",
    startPrograms: (side, given) =>
      startPrograms(
        {
          async call(slot, method, input) {
            if (
              slot === "grants" &&
              method === "expose" &&
              (input as { to?: string }).to === management
            )
              await delay(300);
            return side.call(slot, method, input);
          },
        },
        { ...given, log: () => {}, computer: { path: "" }, assistant: false },
      ),
  });
  const again = personOf(app, s.home);
  t.after(async () => {
    await again.close();
    await app.close();
  });
  type Listed = { agents: { agent: string; status: { state: string; detail?: string } }[] };
  let first: Listed | undefined;
  await until(async () => {
    first = await again.call<Listed>("agents", "list").catch(() => undefined);
    return first !== undefined;
  }, "management to answer");
  const status = first?.agents.find((one) => one.agent === agent)?.status;
  assert.ok(status);
  assert.notEqual(status.state, "down", status.detail);
  assert.equal((await app.firstRun)?.management, management);
});

/** Management's four functions, as an agent holding a skill and a control unit is offered them. */
const MANAGEMENTS = [
  "settings__skill",
  "control__capability_list",
  "control__capability_mount",
  "control__capability_unmount",
];
/** A skill of the person's, as `skills.add` takes it. */
const REVIEW = {
  files: {
    "SKILL.md": "---\nname: review\ndescription: Review a change.\n---\n\nRead the diff.\n",
  },
};
/** One agent of a home's: its id and the person's slot to its conversation. */
type Holder = { agent: string; slot: string };

/**
 * The stand-in model, signed in to: each request's offered functions and its input, kept in
 * `asked`, and every one answered with nothing.
 */
async function signedIn(t: test.TestContext) {
  const fake = await fakeOpenAI();
  const asked: { tools: string[]; input: string }[] = [];
  const fetch = async (request: Request) => {
    if (!request.url.endsWith("/responses")) return fake.handle(request);
    const body = (await request.clone().json()) as { tools?: { name: string }[]; input?: unknown };
    asked.push({
      tools: (body.tools ?? []).map((one) => one.name),
      input: JSON.stringify(body.input ?? []),
    });
    fake.script({ events: [completed([])] });
    return fake.handle(request);
  };
  const s = await open(t, undefined, fetch);
  const { person, ran } = await s.start();
  const { authorizeUrl } = await person.call<{ authorizeUrl: string }>("login", "start", {
    redirectUri: "http://127.0.0.1:4321/oauth/chatgpt",
  });
  await person.call("login", "complete", { callbackUrl: await fake.authorize(authorizeUrl) });
  await person.call("skills", "add", REVIEW);
  return { s, fetch, asked, person, management: ran?.management as string };
}

/**
 * A home with `count` agents, each holding a skill and an AgentOrg control unit, signed in to the
 * stand-in model, stopped once the first one's first turn has ended, which offers all four.
 */
async function holdingSkillAndControl(t: test.TestContext, count = 1) {
  const { s, fetch, asked, person, management } = await signedIn(t);
  const holders: Holder[] = [];
  for (let i = 1; i <= count; i++) {
    const agent = await createAssistant(person, `Holder ${i}`);
    await person.call("agents", "expose", { agent, skill: "review" });
    await person.call("agents", "addUnit", {
      agent,
      unit: { provider: management, unit: "control", values: { templates: ["assistant"] } },
    });
    holders.push({ agent, slot: await chatOf(person, agent) });
  }
  const [first] = holders as [Holder];
  await person.call(first.slot, "send", { text: "Hi!" });
  await until(() => asked.length >= 1, "the agent to be asked");
  await until(
    async () => (await person.call<{ state: string }>(first.slot, "state")).state === "idle",
    "the turn to end",
  );
  for (const name of MANAGEMENTS) assert.ok(asked[0]?.tools.includes(name), name);
  await s.stop();
  asked.length = 0;
  return { s, fetch, asked, management, holders, ...first };
}
type Held = Awaited<ReturnType<typeof holdingSkillAndControl>>;

/**
 * Send an agent a message as early as the person's calls reach its chat, and wait for the first
 * model request with it: whether it was sent before management was connected and before the
 * app's start completed, and the functions that request offered.
 */
async function sentAsEarlyAsItCan(
  app: App,
  person: Person,
  held: Pick<Held, "asked" | "management">,
  to: Holder,
) {
  let started = false;
  void app.firstRun.then(() => {
    started = true;
  });
  const text = `Hi again, ${to.agent}!`;
  for (let i = 0; ; i++) {
    const sent = await person.call(to.slot, "send", { text }).then(
      () => true,
      () => false,
    );
    if (sent) break;
    if (i > 5000) assert.fail("the chat never took the message");
    await delay(2);
  }
  const early = { beforeManagement: !app.hub.connected(held.management), beforeStart: !started };
  const first = () => held.asked.find((one) => one.input.includes(text));
  await until(() => first() !== undefined, "the agent to be asked");
  await until(
    async () => (await person.call<{ state: string }>(to.slot, "state")).state === "idle",
    "the turn to end",
  );
  return { early, offered: first()?.tools ?? [] };
}
const offersAll = (offered: string[]) => {
  for (const name of MANAGEMENTS) assert.ok(offered.includes(name), `${name}: ${offered}`);
};

/** The app on a home already made, its start under way, and the person reaching it from then. */
async function started(t: test.TestContext, held: Held) {
  const app = await startApp({
    home: held.s.home,
    defaultPort: 0,
    firstRun: { log: () => {}, computer: { path: "" }, fetch: held.fetch, assistant: false },
  });
  const person = personOf(app, held.s.home);
  t.after(async () => {
    await person.close();
    await app.close();
  });
  return { app, person };
}

test("a message sent as early as the agent's chat takes it while the app starts is answered by a first request that offers management's skill and control functions", async (t) => {
  const held = await holdingSkillAndControl(t);
  const { app, person } = await started(t, held);
  const sent = await sentAsEarlyAsItCan(app, person, held, held);
  assert.ok(sent.early.beforeStart, "sent before the app's start completed");
  offersAll(sent.offered);
});

/** Take off each provider's exposures to management, as the Hub does when their contract changes. */
function unexposeProviders(hub: HubState, management: string) {
  for (const b of hub.bindings(management))
    if (
      b.consumer === management &&
      b.exposed &&
      (b.export === "provider" || b.export === "capabilities")
    )
      hub.unexpose(PERSON, management, b.slot);
}

test("the same right after an upgrade-style start, its bindings there before management, whose providers are exposed to it again slowly", async (t) => {
  const held = await holdingSkillAndControl(t);
  const { management } = held;
  // What the Hub drops as a provider's export changes its contract: each provider's exposures to
  // management. The agent's own slots, to management's tools at settings and control, stay.
  const hub = HubState.open(held.s.home);
  try {
    unexposeProviders(hub, management);
    const agentSlots = hub
      .bindings(held.agent)
      .filter((b) => b.consumer === held.agent && b.provider === management)
      .map((b) => b.slot)
      .sort();
    assert.deepEqual(agentSlots, ["control", "settings"]);
  } finally {
    hub.close();
  }
  // Each exposure to management takes a moment, so management starts that much later.
  const app = await startGateway({
    home: held.s.home,
    ...(await openHub({ home: held.s.home })),
    defaultPort: 0,
    version: "0.0.0-test",
    startPrograms: (side, given) =>
      startPrograms(
        {
          async call(slot, method, input) {
            if (
              slot === "grants" &&
              method === "expose" &&
              (input as { to?: string }).to === management
            )
              await delay(300);
            return side.call(slot, method, input);
          },
        },
        {
          ...given,
          log: () => {},
          computer: { path: "" },
          fetch: held.fetch,
          assistant: false,
        },
      ),
  });
  const person = personOf(app, held.s.home);
  t.after(async () => {
    await person.close();
    await app.close();
  });
  const sent = await sentAsEarlyAsItCan(app, person, held, held);
  assert.ok(sent.early.beforeManagement, "sent before management was connected");
  offersAll(sent.offered);
});

/**
 * `agent.settings@2` as a release before defined it, as management's tests keep it: what its
 * agents declared at their `settings` slot, bound to management's export of the same name. The
 * contract is gone from this release.
 */
const OLD_SETTINGS = describeInterface(
  defineInterface({
    name: "agent.settings",
    major: 2,
    kind: "rpc",
    methods: {
      get: method({
        input: z.object({}),
        output: z.object({ mounted: z.array(SettingsRoot).max(ROOTS_MAX) }),
      }),
      skill: method({
        input: z.object({ name: SkillName, path: SkillPath.optional() }),
        output: z.object({ text: z.string().max(SKILL_FILE_MAX) }),
      }),
    },
    events: { changed: event(z.object({})) },
  }),
);

/**
 * The home as 0.0.41 left it, for each agent: its own settings slot bound to management's
 * agent.settings, the agents@1 it gave one holding control at agents, its control unit's tools at
 * control, and no skill tools at settings; and the providers' exposures to management gone, as
 * the Hub drops them when the agent provider's contract changes. The packed smoke reads the same
 * bindings off homes 0.0.10 to 0.0.41 made.
 */
function asLeftBy0041(held: Held) {
  const { management } = held;
  const declared = (actor: string) => {
    const db = new DatabaseSync(join(held.s.home, "hub.db"), { readOnly: true });
    try {
      const rows = db
        .prepare("SELECT side, name, iface FROM declarations WHERE actor = ? AND dynamic = 0")
        .all(actor) as { side: string; name: string; iface: string }[];
      const of = (side: string) =>
        Object.fromEntries(
          rows.filter((one) => one.side === side).map((one) => [one.name, JSON.parse(one.iface)]),
        );
      return { slots: of("slot"), exports: of("export") };
    } finally {
      db.close();
    }
  };
  const managements = declared(management);
  const agents = held.holders.map(({ agent }) => ({ agent, ...declared(agent) }));
  const hub = HubState.open(held.s.home);
  try {
    unexposeProviders(hub, management);
    hub.declareExternal(management, {
      ...managements,
      exports: { ...managements.exports, settings: OLD_SETTINGS },
    });
    for (const { agent, slots, exports } of agents) {
      hub.unexpose(PERSON, agent, "settings");
      hub.declareExternal(agent, { slots: { ...slots, settings: OLD_SETTINGS }, exports });
      hub.bind(PERSON, {
        consumer: agent,
        slot: "settings",
        provider: management,
        export: "settings",
      });
      hub.expose(PERSON, { provider: management, export: "agents", to: agent, as: "agents" });
      const line = (b: { slot: string; interface: string; provider: string; export: string }) =>
        `${b.slot} ${b.interface} ${b.provider === management ? "management" : "other"} ${b.export}`;
      assert.deepEqual(
        hub
          .bindings(agent)
          .filter((b) => b.consumer === agent && b.provider === management)
          .map(line)
          .sort(),
        [
          "agents agents@1 management agents",
          "control tools@1 management tools",
          "settings agent.settings@2 management settings",
        ],
      );
    }
  } finally {
    hub.close();
  }
}

test("on a home as 0.0.41 left it, the agent declaring its own settings slot, a message sent as early as its chat takes it is answered by a first request that offers management's skill and control functions", async (t) => {
  const held = await holdingSkillAndControl(t);
  asLeftBy0041(held);
  const { app, person } = await started(t, held);
  offersAll((await sentAsEarlyAsItCan(app, person, held, held)).offered);
});

test("on a home as 0.0.41 left it with twenty such agents, a message sent as early as each of the last three made can take it is answered by a first request that offers the four", async (t) => {
  const held = await holdingSkillAndControl(t, 20);
  asLeftBy0041(held);
  const { app, person } = await started(t, held);
  const sent = await Promise.all(
    held.holders.slice(-3).map((to) => sentAsEarlyAsItCan(app, person, held, to)),
  );
  for (const one of sent) offersAll(one.offered);
});

test("a message sent the moment agents.create answers, to an agent made with a skill and an AgentOrg control unit, is answered by a first request that offers the four", async (t) => {
  const { person, asked, management } = await signedIn(t);
  const { creatables } = await person.call<{ creatables: { provider: string; id: string }[] }>(
    "agents",
    "creatable",
  );
  const [assistant] = creatables as [{ provider: string; id: string }];
  const { agent } = await person.call<{ agent: string }>("agents", "create", {
    stack: {
      base: { provider: assistant.provider, creatable: assistant.id },
      units: [
        { provider: management, unit: "skill", values: { skill: "review" } },
        { provider: management, unit: "control", values: { templates: ["assistant"] } },
      ],
    },
    name: "Newcomer",
  });
  const slot = await chatSlot(person, agent);
  await person.call(slot, "send", { text: "Hi, new one!" });
  const first = () => asked.find((one) => one.input.includes("Hi, new one!"));
  await until(() => first() !== undefined, "the agent to be asked");
  await until(
    async () => (await person.call<{ state: string }>(slot, "state")).state === "idle",
    "the turn to end",
  );
  offersAll(first()?.tools ?? []);
});

test("a turn cut off as the app stops goes on when it is started again, with the agent's settings", async (t) => {
  // The model, scripted: its next answer stays out while `held`, as when the app stops mid-turn.
  const fake = await fakeOpenAI();
  const asked: { instructions: string; said: unknown }[] = [];
  let held = false;
  const s = await open(t, undefined, async (request) => {
    if (!request.url.endsWith("/responses")) return fake.handle(request);
    const body = (await request.clone().json()) as { instructions: string; input: unknown[] };
    asked.push({ instructions: body.instructions, said: body.input.at(-1) });
    return held ? new Promise<Response>(() => {}) : fake.handle(request);
  });
  let { person } = await s.start();
  const { authorizeUrl } = await person.call<{ authorizeUrl: string }>("login", "start", {
    redirectUri: "http://127.0.0.1:4321/oauth/chatgpt",
  });
  await person.call("login", "complete", { callbackUrl: await fake.authorize(authorizeUrl) });
  const agent = await createAssistant(person, "Scout", "Scouting ahead.");
  const slot = await chatSlot(person, agent);
  const reached = (one: Person) =>
    one.call(slot, "list").then(
      () => true,
      () => false,
    );
  await until(() => reached(person), "the chat to be exposed");
  held = true;
  await person.call(slot, "send", { text: "a long one" });
  await until(() => asked.length === 1, "the model to be asked");
  await s.stop();

  // The agent is back before management, which holds its settings: the turn waits for them.
  held = false;
  // It answers by sending, which answers all its turn took.
  const sent = { type: "function_call", call_id: "s1", name: "send" };
  fake.script({
    events: [completed([{ ...sent, arguments: '{"message":1,"text":"Went on."}' }])],
  });
  ({ person } = await s.start());
  await until(() => reached(person), "the chat to be back");
  const texts = async () =>
    (await person.call<{ messages: { text: string }[] }>(slot, "history", {})).messages.map(
      (message) => message.text,
    );
  await until(async () => (await texts()).at(-1) === "Went on.", "the turn to go on");
  // The chat has the reply; the line that says it went on is its work's.
  assert.deepEqual(await texts(), ["a long one", "Went on."]);
  // Told what its settings say, which only management can answer.
  assert.match(String(asked[1]?.instructions), /What you are for: Scouting ahead\./);
  assert.match(JSON.stringify(asked[1]?.said), /cut off by a restart/);
  await until(
    async () => (await person.call<{ state: string }>(slot, "state")).state === "idle",
    "the turn to end",
  );
  // Asked as it went on, and once more after its reply, which called nothing: its turn ended there.
  assert.equal(asked.length, 3);
});

test("a model request being tried again is on the agent's Activity, on the conversation's entry, gone at the answer and at giving up", async (t) => {
  // OpenAI's responses on a port of this machine. A request of the conversation's own loop is
  // dropped while it is cut, as a connection that breaks; else each is answered with the next
  // answer. A message heard apart asks for no stop.
  const fake = await fakeOpenAI();
  const cut = { work: false };
  type Answer = Script | ((number: number) => Script);
  const answers: Answer[] = [];
  /** The number the newest message a request reads starts with, as a loop is shown it. */
  const numberOf = (input: { role?: string; content?: unknown }[]) => {
    const words = (item: { content?: unknown }) =>
      typeof item.content === "string" ? item.content : JSON.stringify(item.content ?? "");
    const said = input.findLast((item) => item.role === "user" && /^\[\d+\]/.test(words(item)));
    return Number(/\[(\d+)\]/.exec(said ? words(said) : "")?.[1] ?? 0);
  };
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk as Buffer);
    const body = Buffer.concat(chunks);
    const asked = JSON.parse(String(body)) as {
      tools?: { name: string }[];
      input: { role?: string; content?: unknown }[];
    };
    const heard = (asked.tools ?? []).some((tool) => tool.name === "route");
    if (!heard && cut.work) {
      request.socket.destroy();
      return;
    }
    const next = (heard ? undefined : answers.shift()) ?? { events: [completed([])] };
    fake.script(typeof next === "function" ? next(numberOf(asked.input)) : next);
    const answer = await fake.handle(
      new Request(`https://api.openai.com${request.url}`, {
        method: request.method,
        headers: { authorization: request.headers.authorization ?? "" },
        body,
      }),
    );
    response.writeHead(answer.status, Object.fromEntries(answer.headers));
    if (answer.body) for await (const chunk of answer.body) response.write(chunk);
    response.end();
  });
  const port = await new Promise<number>((resolve) =>
    server.listen(0, "127.0.0.1", () => resolve((server.address() as AddressInfo).port)),
  );
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  const s = await open(t, undefined, async (request) => {
    const url = new URL(request.url);
    if (!url.pathname.endsWith("/responses")) return fake.handle(request);
    return fetch(`http://127.0.0.1:${port}${url.pathname}`, {
      method: request.method,
      headers: request.headers,
      body: await request.text(),
      signal: request.signal,
    });
  });
  const { person } = await s.start();
  const { authorizeUrl } = await person.call<{ authorizeUrl: string }>("login", "start", {
    redirectUri: "http://127.0.0.1:4321/oauth/chatgpt",
  });
  await person.call("login", "complete", { callbackUrl: await fake.authorize(authorizeUrl) });
  const agent = await createAssistant(person, "Scout");
  const slot = await chatSlot(person, agent);
  await until(
    () =>
      person.call(slot, "list").then(
        () => true,
        () => false,
      ),
    "the chat to be exposed",
  );
  // Its Activity, read as a page reads it: the view's operation, through the person's own slot.
  type Retry = { attempt: number; of: number; at: string };
  type Read = {
    works: { id: string; title: string; state: string; failed?: true; retrying?: Retry }[];
    retrying?: Retry;
  };
  const { capabilities } = await person.call<{
    capabilities: {
      views: { kind: string; operation?: string; slot?: string }[];
      person: { operations: Record<string, string> };
    }[];
  }>("agents", "get", { agent });
  const held = capabilities.find((one) => one.views.some((view) => view.kind === "activity"));
  const view = held?.views.find((one) => one.kind === "activity");
  const tools = view?.slot ? held?.person.operations[view.slot] : undefined;
  assert.ok(tools && view?.operation, "the agent's Activity is read through the person's slot");
  const activity = async () =>
    JSON.parse(
      (
        await person.call<{ output: string }>(tools, "call", {
          name: view.operation,
          arguments: {},
        })
      ).output,
    ) as Read;
  const texts = async () =>
    (await person.call<{ messages: { text: string }[] }>(slot, "history", {})).messages.map(
      (message) => message.text,
    );
  const idle = () =>
    until(
      async () => (await person.call<{ state: string }>(slot, "state")).state === "idle",
      "the agent to be idle",
    );
  /** Each retry Activity said, in the order it changed, read from `read` until `done`. */
  const watch = async (
    read: () => Promise<Retry | undefined>,
    done: (seen: Retry[]) => boolean,
  ) => {
    const seen: Retry[] = [];
    await until(async () => {
      const now = await read();
      if (now && now.attempt !== seen.at(-1)?.attempt) seen.push(now);
      return done(seen);
    }, "the retries to be said");
    return seen;
  };
  /**
   * The retries as they were said: each one later than the one before, of ten at most, beginning
   * after it was asked for, and soon. A slow read may miss one, as a page would; not the order.
   */
  const sane = (seen: Retry[], asked: number) => {
    for (const [i, retry] of seen.entries()) {
      if (i > 0) assert.ok(retry.attempt > (seen[i - 1] as Retry).attempt, JSON.stringify(seen));
      assert.equal(retry.of, 10);
      const at = Date.parse(retry.at);
      assert.ok(at > asked && at <= Date.now() + 2 ** retry.attempt * 1100, retry.at);
    }
  };

  const sent = { type: "function_call", call_id: "s1", name: "send" };
  const sends = (text: string) => (number: number) => ({
    events: [completed([{ ...sent, arguments: JSON.stringify({ message: number, text }) }])],
  });
  /** The conversation's own entry in Activity. */
  const conversation = async () =>
    (await activity()).works.find((one) => one.title === "This conversation");

  // A message: the conversation's own loop's request, cut, is tried again, said on its entry, and
  // goes when it answers once the connection is back.
  cut.work = true;
  answers.push(sends("Here."));
  let asked = Date.now();
  await person.call(slot, "send", { text: "Are you there?" });
  const first = await watch(
    async () => (await conversation())?.retrying,
    (seen) => (seen.at(-1)?.attempt ?? 0) >= 2,
  );
  sane(first, asked);
  cut.work = false;
  await until(async () => (await texts()).at(-1) === "Here.", "the conversation to answer");
  await idle();
  assert.equal((await conversation())?.retrying, undefined);
  assert.equal((await activity()).retrying, undefined);

  // Given up: the try after a retry asks for a wait longer than a minute, so its failure is the
  // answer, and the retry goes with it.
  answers.push({ status: 429, code: "rate_limit_exceeded", retryAfterMs: "61000" });
  cut.work = true;
  asked = Date.now();
  await person.call(slot, "send", { text: "Once more." });
  const again = await watch(
    async () => (await conversation())?.retrying,
    (seen) => seen.length === 1,
  );
  sane(again, asked);
  cut.work = false;
  await until(async () => (await conversation())?.failed === true, "the conversation to fail");
  await idle();
  assert.equal((await conversation())?.retrying, undefined);
  assert.equal((await activity()).retrying, undefined);
});

test("a home an earlier release ran starts as a fresh one: its package Actors closed, its files left", async (t) => {
  const home = newFolder("agentorg-programs-");
  // Made as an earlier release made them: a package Actor recorded in the Hub, and its stores.
  const earlier = HubState.open(home);
  earlier.close();
  const db = new DatabaseSync(join(home, "hub.db"));
  const agent = "act_earlier";
  db.prepare(
    "INSERT INTO actors (id, name, package, state, created_at) VALUES (?, 'Old agent', ?, 'running', ?)",
  ).run(agent, `sha256-${"0".repeat(64)}`, new Date().toISOString());
  db.close();
  writeFileSync(join(home, "storage.db"), "what an earlier release stored");
  const sha = () =>
    createHash("sha256")
      .update(readFileSync(join(home, "storage.db")))
      .digest("hex");
  const stored = sha();

  const problems: string[] = [];
  const app = await startApp({
    home,
    defaultPort: 0,
    firstRun: { log: (line) => problems.push(line) },
  });
  const person = personOf(app, home);
  t.after(async () => {
    await person.close();
    await app.close();
  });
  const ran = await app.firstRun;
  assert.deepEqual(problems, []);
  assert.ok(ran?.management && app.hub.connected(ran.management));
  assert.equal(app.hub.state.actor(agent).state, "closed");
  // Nothing is made again: the person creates agents anew.
  assert.deepEqual((await person.call<{ agents: unknown[] }>("agents", "list")).agents, []);
  assert.ok(await createAssistant(person, "New agent"));
  assert.equal(sha(), stored);
});

/**
 * AgentOrg Mac's service, stood in for: its record in `root`'s `mac`, naming a server here that
 * counts what it is asked, by method and path. Each switch answers `switchStatus`, until
 * `answerSwitches` says otherwise.
 */
async function macStandIn(t: test.TestContext, root: string, switchStatus = 200) {
  const asked = new Map<string, number>();
  let switching = switchStatus;
  const mac = createServer((request, response) => {
    const key = `${request.method} ${request.url}`;
    asked.set(key, (asked.get(key) ?? 0) + 1);
    if (request.method === "PUT") response.statusCode = switching;
    response.setHeader("Content-Type", "application/json");
    response.end(JSON.stringify(request.url === "/v1/info" ? { made: [], version: "9.9.9" } : {}));
  });
  await new Promise<void>((done) => mac.listen(0, "127.0.0.1", done));
  t.after(() => {
    mac.close();
    mac.closeAllConnections();
  });
  const record = join(root, "mac");
  mkdirSync(record);
  const { port } = mac.address() as AddressInfo;
  /** Its record names the service's process as `pid`, one that runs. */
  const runAs = (pid: number) =>
    writeFileSync(
      join(record, "server.json"),
      JSON.stringify({ url: `http://127.0.0.1:${port}`, pid }),
    );
  runAs(process.pid);
  writeFileSync(join(record, "control-token"), "stand-in");
  /**
   * How many requests it was asked whose method and path start so. Management reads the computer
   * unit's form and capability once as the app starts, each a `GET /v1/setup`, as a try may.
   */
  const count = (start: string) =>
    [...asked].reduce((sum, [key, times]) => sum + (key.startsWith(start) ? times : 0), 0);
  const answerSwitches = (status: number) => {
    switching = status;
  };
  return { record, runAs, count, answerSwitches };
}

/** A start at `home` that makes the first Assistant, its calls answered by `stand` where it does. */
const firstStart = async (
  home: string,
  root: string,
  record: string,
  log: (line: string) => void,
  stand: (slot: string, method: string, input: unknown) => Promise<unknown> | undefined,
) =>
  startGateway({
    home,
    ...(await openHub({ home })),
    defaultPort: 0,
    version: "0.0.0-test",
    startPrograms: (side, given) =>
      startPrograms(
        {
          call: async (slot, method, input) =>
            (await stand(slot, method, input)) ?? side.call(slot, method, input),
        },
        {
          ...given,
          log,
          computer: {
            path: "",
            dataFolder: join(root, "unused"),
            webUrl: "http://127.0.0.1:9/mcp",
            agentsFolder: join(root, "Agents"),
            macRecord: record,
          },
          assistant: true,
        },
      ),
  });
const NOT_OPEN = "The AgentOrg app isn't open on this Mac. Open it to use this computer.";

test("a first Assistant whose computer the check refuses is made once another service answers, a try again asking only whether one does, and a try waiting ends at close", async (t) => {
  const root = newFolder("agentorg-again-");
  const home = newFolder("agentorg-programs-");
  const mac = await macStandIn(t, root);
  // Management's check and create, stood in for: the check refuses the computer `refusing` times.
  let refusing = Number.POSITIVE_INFINITY;
  let catalogs = 0;
  const checked: z.infer<typeof creation.methods.check.input>[] = [];
  const created: unknown[] = [];
  const said: string[] = [];
  const start = () =>
    firstStart(
      home,
      root,
      mac.record,
      (line) => said.push(line),
      (slot, method, input) => {
        if (slot !== "creation") return undefined;
        if (method === "catalog") catalogs++; // Let the real catalog answer each try.
        if (method === "check") {
          checked.push(creation.methods.check.input.parse(input));
          return Promise.resolve({
            problems: checked.length <= refusing ? [{ unit: 0, message: NOT_OPEN }] : [],
          });
        }
        if (method === "create") {
          created.push(input);
          return Promise.resolve({ agent: "act_stand_in" });
        }
        return undefined;
      },
    );
  const notYet = () =>
    said.filter((line) => line === `First run: the Assistant isn't made yet: ${NOT_OPEN}`).length;

  // Refused at the first try. The one a second later asks only whether a service answers: the
  // same one does, so it asks nothing more, and says nothing.
  const app = await start();
  t.after(() => app.close());
  await until(() => checked.length === 1, "the first try");
  // Management's two setup reads, and the first try's.
  await until(() => mac.count("GET /v1/setup") >= 3, "the setup reads so far");
  const [info, setup] = [mac.count("GET /v1/info"), mac.count("GET /v1/setup")];
  await until(() => mac.count("GET /v1/info") > info, "a try again");
  await delay(100);
  assert.deepEqual([checked.length, mac.count("GET /v1/setup"), notYet()], [1, setup, 1]);
  // Closed while the next try waits: at once, with nothing more tried or said.
  const lines = said.length;
  const closing = Date.now();
  await app.close();
  assert.ok(Date.now() - closing < 1_500, `closed in ${Date.now() - closing} ms`);
  assert.equal(checked.length, 1);
  assert.equal(said.length, lines);

  // The next start: refused at its first try; once another service answers, the try after it
  // makes it, its parts not switched on again.
  refusing = 2;
  const again = await start();
  t.after(() => again.close());
  await until(() => checked.length === 2, "the next start's first try");
  mac.runAs(process.ppid);
  await until(() => created.length === 1, "the first Assistant to be made");
  assert.equal(checked.length, 3);
  assert.equal(catalogs, 3);
  const ran = await again.firstRun;
  assert.ok(ran?.executor);
  for (const { choice, stack } of checked) {
    assert.equal(choice.executor, ran.executor);
    assert.deepEqual(stack.base, { provider: ran.placement, creatable: "assistant" });
    assert.equal(stack.template, "assistant");
  }
  const [first, next, retry] = checked;
  assert.ok(first && next && retry);
  assert.notEqual(next.choice.revision, first.choice.revision);
  assert.deepEqual(retry.choice, next.choice);
  assert.deepEqual(created, [
    { choice: retry.choice, request: { name: "Assistant", stack: retry.stack } },
  ]);
  assert.equal(notYet(), 2);
  assert.equal(mac.count("PUT /v1/setup/"), 3);
  const { at: _, ...kept } = JSON.parse(
    readFileSync(join(home, "programs", "assistant.json"), "utf8"),
  );
  assert.deepEqual(kept, { switched: true, made: true, agent: "act_stand_in" });
});

test("a first Assistant's computer whose switch fails is tried no more at that start, even once another service answers, and the next start switches its parts on and adds it", async (t) => {
  const root = newFolder("agentorg-switch-");
  const home = newFolder("agentorg-programs-");
  // Each switch is refused, which the connector answers as a part not switched on.
  const mac = await macStandIn(t, root, 500);
  // Made without its computer at a start before, waiting for AgentOrg Mac.
  mkdirSync(join(home, "programs"), { recursive: true });
  const file = join(home, "programs", "assistant.json");
  writeFileSync(file, JSON.stringify({ made: true, agent: "act_stand_in", computer: "waiting" }));
  const kept = () => {
    const { at: _, ...rest } = JSON.parse(readFileSync(file, "utf8"));
    return rest;
  };
  // Management's calls on the agent, stood in for, and the computer unit's form counted.
  let forms = 0;
  const added: unknown[] = [];
  const said: string[] = [];
  const start = () =>
    firstStart(
      home,
      root,
      mac.record,
      (line) => {
        // The switch fails: saying a part wasn't switched on throws.
        if (line.includes("couldn't be switched on")) throw new Error("The switch failed.");
        said.push(line);
      },
      (slot, method, input) => {
        if (slot !== "agents") return undefined;
        if (method === "list") return Promise.resolve({ agents: [{ agent: "act_stand_in" }] });
        if (method === "get") return Promise.resolve({ units: [] });
        if (method === "units") forms++;
        if (method === "addUnit") {
          added.push(input);
          return Promise.resolve({});
        }
        return undefined;
      },
    );

  // The first try switches each part once, and fails.
  const app = await start();
  t.after(() => app.close());
  await until(
    () => said.some((line) => line.startsWith("First run: the Assistant's computer couldn't")),
    "the first try",
  );
  assert.equal(mac.count("PUT /v1/setup/"), 3);
  // Its tries end there: past the second the next would come, with another service answering,
  // nothing more is asked or added, and the file still waits. Management's two setup reads come
  // first.
  await until(() => mac.count("GET /v1/setup") >= 2, "management's setup reads");
  const [info, setup] = [mac.count("GET /v1/info"), mac.count("GET /v1/setup")];
  mac.runAs(process.ppid);
  await delay(1_500);
  assert.deepEqual(
    [
      mac.count("GET /v1/info"),
      mac.count("GET /v1/setup"),
      mac.count("PUT /v1/setup/"),
      forms,
      added.length,
    ],
    [info, setup, 3, 0, 0],
  );
  assert.deepEqual(kept(), { made: true, agent: "act_stand_in", computer: "waiting" });

  // The next start switches its parts on and adds it.
  await app.close();
  mac.answerSwitches(200);
  const again = await start();
  t.after(() => again.close());
  await until(() => said.includes("First run: the Assistant's computer is added."), "its add");
  assert.deepEqual([mac.count("PUT /v1/setup/"), forms, added.length], [6, 1, 1]);
  assert.deepEqual(kept(), {
    switched: true,
    made: true,
    agent: "act_stand_in",
    computer: "added",
  });
});
