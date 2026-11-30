// First run on a fresh home: the programs made once and started in this process, and the person
// reaching management and each agent's chat through `/api`, as `agentorg call` does.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import type { AddressInfo } from "node:net";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { after } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { Computer } from "@agentorg/computer-sdk";
import { startGateway } from "@agentorg/gateway";
import { HubState, PERSON } from "@agentorg/hub";
import {
  agents,
  ROOTS_MAX,
  SettingsRoot,
  SKILL_FILE_MAX,
  SkillName,
  SkillPath,
  unitProvider,
} from "@agentorg/interfaces";
import { defineInterface, describeInterface, event, method, Refused } from "@agentorg/sdk";
import { connect } from "@agentorg/sdk/client";
import type { AgentPlugin } from "assistant/plugins";
import { completed, fakeOpenAI, type Script } from "chatgpt/fake-openai";
import type { Context } from "cordis";
import WebSocket from "ws";
import { z } from "zod";
import { type App, type ProgramsOptions, startApp } from "../src/index.ts";
import { closePackageActors, FIRST_CONTROL, startPrograms } from "../src/programs.ts";

type Reply = {
  id?: number;
  sub?: number;
  result?: unknown;
  error?: { code?: string };
  payload?: unknown;
};

function personOf(app: App, home: string) {
  const socket = new WebSocket(`${app.url.replace("http", "ws")}/api`, {
    headers: { Authorization: `Bearer ${readFileSync(join(home, "cli-token"), "utf8").trim()}` },
  });
  const opened = new Promise((done) => socket.once("open", done));
  let id = 0;
  const waiting = new Map<number, (reply: Reply) => void>();
  const heard: Reply[] = [];
  const hearing = new Set<(reply: Reply) => void>();
  socket.on("message", (data) => {
    const reply = JSON.parse(String(data)) as Reply;
    if (reply.sub !== undefined) {
      heard.push(reply);
      for (const one of hearing) one(reply);
    } else if (reply.id !== undefined) waiting.get(reply.id)?.(reply);
  });
  return {
    heard,
    /** Be told of each event as it is heard. */
    hear(listener: (reply: Reply) => void) {
      hearing.add(listener);
    },
    close: async () => {
      await opened;
      socket.close();
    },
    async subscribe(slot: string, event: string) {
      await opened;
      socket.send(JSON.stringify({ sub: ++id, op: "subscribe", slot, event }));
      return id;
    },
    async call<T = Record<string, never>>(
      slot: string,
      method: string,
      input: unknown = {},
    ): Promise<T> {
      await opened;
      const reply = await new Promise<Reply>((done) => {
        waiting.set(++id, done);
        socket.send(JSON.stringify({ id, op: "call", slot, method, input }));
      });
      if (reply.error)
        throw Object.assign(new Error(JSON.stringify(reply.error)), { code: reply.error.code });
      return reply.result as T;
    },
  };
}
type Person = ReturnType<typeof personOf>;

async function until(condition: () => boolean | Promise<boolean>, what: string) {
  for (let i = 0; i < 2000; i++) {
    if (await condition()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.fail(`timed out waiting for ${what}`);
}
/** This machine's screen and the person's own browser are never a test's: off, whatever is ready. */
const NEITHER = { screen: "off", ownBrowser: "none" };
const refused = (code: string) => (error: unknown) => (error as { code?: string }).code === code;
/** The browser Playwright installed for the tests. */
function headlessShell(): string {
  const root =
    process.env.PLAYWRIGHT_BROWSERS_PATH ??
    (process.platform === "darwin"
      ? join(homedir(), "Library", "Caches", "ms-playwright")
      : join(homedir(), ".cache", "ms-playwright"));
  // With no browsers installed at all, there is no such folder to read.
  const installed = existsSync(root) ? readdirSync(root) : [];
  for (const entry of installed.filter((one) => one.startsWith("chromium_headless_shell")))
    for (const inner of readdirSync(join(root, entry), { withFileTypes: true }))
      if (inner.isDirectory())
        for (const file of ["chrome-headless-shell", "headless_shell"])
          if (existsSync(join(root, entry, inner.name, file)))
            return join(root, entry, inner.name, file);
  throw new Error(
    `No headless shell under ${root}: run npx playwright install --only-shell chromium`,
  );
}
/**
 * A real service on `data`, as the person would start it, stopped when the test ends. It drives the
 * headless shell: left to itself, the service starts the Chrome installed on the machine.
 */
async function startService(t: test.TestContext, data: string, more: string[] = []) {
  const service = spawn(
    process.execPath,
    [
      join(
        dirname(createRequire(import.meta.url).resolve("@agentorg/computer")),
        "agentcomputer.js",
      ),
      "serve",
      "--listen",
      "127.0.0.1:0",
      "--data",
      data,
      "--browser-path",
      headlessShell(),
      ...more,
    ],
    { stdio: "ignore" },
  );
  t.after(async () => {
    if (service.exitCode === null) {
      service.kill("SIGTERM");
      await once(service, "exit");
    }
  });
  await until(() => existsSync(join(data, "server.json")), "the service to start");
  return {
    apiUrl: JSON.parse(readFileSync(join(data, "server.json"), "utf8")).url as string,
    apiKey: readFileSync(join(data, "control-token"), "utf8").trim(),
  };
}
type Binding = { consumer: string; slot: string; provider: string; export: string };
const wiring = async (person: Person, actor: string) =>
  (await person.call<{ bindings: Binding[] }>("bindings", "list", { actor })).bindings
    .filter((b) => b.consumer === actor)
    .map((b) => `${b.slot} ${b.provider}.${b.export}`)
    .sort();
/** The slot the agent's chat was exposed to the person under, found as the pages find it. */
const chatSlot = async (person: Person, agent: string) => {
  const { bindings } = await person.call<{ bindings: Binding[] }>("bindings", "list", {
    actor: "person",
  });
  return bindings.find((b) => b.provider === agent && b.export === "chat")?.slot as string;
};

const folders: string[] = [];
after(() => {
  for (const one of folders) rmSync(one, { recursive: true, force: true });
});
/**
 * A new folder, removed after the file's last test. A test's after hooks run in the order added,
 * so one added here would run before the hook that stops the app writing in it.
 */
const newFolder = (prefix: string) => {
  const one = mkdtempSync(join(tmpdir(), prefix));
  folders.push(one);
  return one;
};

async function open(
  t: test.TestContext,
  computer?: {
    dataFolder: string;
    webUrl: string;
    agentsFolder: string;
    macRecord?: string | null;
  },
  fetch?: (request: Request) => Promise<Response>,
  firstRun: {
    assistant?: boolean;
    log?: (line: string) => void;
    carried?: ProgramsOptions["carried"];
  } = {},
) {
  const home = newFolder("agentorg-programs-");
  const started: { app: App; person: Person }[] = [];
  /** Start the app, giving the first Assistant as `open` was asked unless `assistant` says. */
  const start = async (assistant = firstRun.assistant ?? false) => {
    const app = await startApp({
      home,
      defaultPort: 0,
      firstRun: {
        log: firstRun.log ?? (() => {}),
        // An empty path: the test starts any service itself.
        computer: { path: "", ...computer },
        ...(fetch ? { fetch } : {}),
        // Made only where a test asks for it, so no other test's agents change.
        assistant,
        ...(firstRun.carried ? { carried: firstRun.carried } : {}),
      },
    });
    const person = personOf(app, home);
    started.push({ app, person });
    return { app, person, ran: await app.firstRun };
  };
  const stop = async () => {
    const last = started.pop();
    await last?.person.close();
    await last?.app.close();
  };
  t.after(async () => {
    while (started.length) await stop();
  });
  return { home, start, stop };
}

const createAssistant = async (person: Person, name: string, purpose?: string) => {
  const { creatables } = await person.call<{ creatables: { provider: string; id: string }[] }>(
    "agents",
    "creatable",
  );
  const [assistant] = creatables;
  assert.equal(assistant?.id, "assistant");
  return (
    await person.call<{ agent: string }>("agents", "create", {
      stack: { base: { provider: assistant.provider, creatable: assistant.id }, units: [] },
      name,
      ...(purpose ? { purpose } : {}),
    })
  ).agent;
};

test("first run makes the programs once, connected to each other, with no installer", async (t) => {
  const s = await open(t);
  const { person, ran, app } = await s.start();
  const { chatgpt, agents, mcp, computer, management } = ran as NonNullable<typeof ran>;
  for (const id of [chatgpt, agents, mcp, computer, management])
    assert.ok(id && app.hub.connected(id));
  assert.deepEqual(await wiring(person, agents as string), [
    "actors hub.actors",
    `model ${chatgpt}.session`,
  ]);
  assert.deepEqual(await wiring(person, mcp as string), ["actors hub.actors"]);
  const person_ = await wiring(person, "person");
  for (const expected of [
    `login ${chatgpt}.login`,
    `agents ${management}.agents`,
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
  for (const name of ["chatgpt", "agents", "mcp", "management"]) {
    const { mode } = statSync(join(s.home, "programs", `${name}.identity`));
    assert.equal(mode & 0o777, 0o600);
  }

  await s.stop();
  const again = await s.start();
  assert.deepEqual(
    [again.ran?.chatgpt, again.ran?.agents, again.ran?.mcp, again.ran?.management],
    [chatgpt, agents, mcp, management],
  );
  assert.equal(
    (await again.person.call<{ providers: unknown[] }>("agents", "providers")).providers.length,
    1,
  );
});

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
    defaultPort: 0,
    version: "0.0.0-test",
    closePackageActors,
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

/** The person's slot to an agent's conversation, once it answers. */
async function chatOf(person: Person, agent: string) {
  const slot = await chatSlot(person, agent);
  await until(
    () =>
      person.call(slot, "list").then(
        () => true,
        () => false,
      ),
    "the chat to be exposed",
  );
  return slot;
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
    defaultPort: 0,
    version: "0.0.0-test",
    closePackageActors,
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

test("an agent given Memory keeps a line it writes, and is told it at its next turn and after the app starts again", async (t) => {
  // The model, scripted: each of the agent's requests answered in turn, nothing once those run out,
  // and a message heard apart asks for no stop. What each of its requests is told and offered is
  // kept.
  const fake = await fakeOpenAI();
  const worker: { instructions: string; tools: string[] }[] = [];
  const answers: object[][] = [];
  const s = await open(t, undefined, async (request) => {
    if (!request.url.endsWith("/responses")) return fake.handle(request);
    const body = (await request.clone().json()) as {
      instructions: string;
      input: unknown[];
      tools?: { name: string }[];
    };
    const tools = (body.tools ?? []).map((tool) => tool.name);
    if (tools.includes("route")) {
      fake.script({ events: [completed([])] });
      return fake.handle(request);
    }
    worker.push({ instructions: body.instructions, tools });
    fake.script({ events: [completed((answers.shift() ?? []) as never)] });
    return fake.handle(request);
  });
  let { person } = await s.start();
  const { authorizeUrl } = await person.call<{ authorizeUrl: string }>("login", "start", {
    redirectUri: "http://127.0.0.1:4321/oauth/chatgpt",
  });
  await person.call("login", "complete", { callbackUrl: await fake.authorize(authorizeUrl) });
  // Made from a stack that names management's Memory unit, as it is on offer.
  const { units } = await person.call<{ units: { id: string; provider: string }[] }>(
    "agents",
    "units",
  );
  const management = units.find((one) => one.id === "memory")?.provider;
  assert.ok(management);
  const { creatables } = await person.call<{ creatables: { provider: string; id: string }[] }>(
    "agents",
    "creatable",
  );
  const [assistant] = creatables;
  assert.ok(assistant);
  const { agent } = await person.call<{ agent: string }>("agents", "create", {
    stack: {
      base: { provider: assistant.provider, creatable: assistant.id },
      units: [{ provider: management, unit: "memory" }],
    },
    name: "Keeper",
  });
  const slot = await chatSlot(person, agent);
  const reached = (one: Person) =>
    one.call(slot, "list").then(
      () => true,
      () => false,
    );
  /** Send a message and wait for the agent's turn to end; what its first worker request was told. */
  const turn = async (text: string) => {
    const from = worker.length;
    await person.call(slot, "send", { text });
    await until(() => worker.length > from, "the worker to be asked");
    await until(
      async () => (await person.call<{ state: string }>(slot, "state")).state === "idle",
      "the turn to end",
    );
    return worker[from] as (typeof worker)[number];
  };
  const line = /\nWhat you remember:\n- \[1\] The person is called Sam\. \(\d{4}-\d{2}-\d{2}\)\n/;
  await until(() => reached(person), "the chat to be exposed");

  // Told "Call me Sam.", the worker writes it down.
  answers.push([
    {
      type: "function_call",
      call_id: "m1",
      name: "memory__edit",
      arguments: JSON.stringify({ action: "add", text: "The person is called Sam." }),
    },
  ]);
  const first = await turn("Call me Sam.");
  assert.ok(first.tools.includes("memory__edit"), "offered memory's function");
  assert.match(first.instructions, /\nYou remember nothing yet\.\n/, "nothing remembered yet");
  // At its next turn it is told the line.
  assert.match((await turn("What's my name?")).instructions, line);
  // And after the app starts again, from the agent's own store.
  await s.stop();
  ({ person } = await s.start());
  await until(() => reached(person), "the chat to be back");
  assert.match((await turn("Still there?")).instructions, line);
});

test("an agent whose settings name a plugin the app doesn't carry runs without it, and says why", async (t) => {
  const s = await open(t);
  let { person } = await s.start();
  const agent = await createAssistant(person, "Scout");
  await s.stop();
  // A capability made of a plugin this version doesn't carry, as a later version may have kept.
  const path = join(s.home, "programs", "management", "manager.json");
  const kept = JSON.parse(readFileSync(path, "utf8"));
  kept.agents[agent].capabilities.push({
    id: "search",
    title: "Search",
    slots: [],
    surfaces: [],
    views: [],
    plugins: [{ name: "search" }],
  });
  writeFileSync(path, JSON.stringify(kept));
  ({ person } = await s.start());
  const status = async () =>
    (await person.call<{ status: { state: string; detail?: string } }>("agents", "get", { agent }))
      .status;
  const without = {
    state: "running",
    detail: "It runs without search: this provider doesn't carry it.",
  };
  await until(
    async () => (await status()).detail !== undefined,
    "the agent to say what it runs without",
  );
  assert.deepEqual(await status(), without);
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

test("a slot not bound to the person is refused, and an exposure's name reaches nothing once gone", async (t) => {
  const s = await open(t);
  const { person } = await s.start();
  await assert.rejects(person.call("nothing", "state"), refused("invalid"));
  await assert.rejects(person.call("agents", "nothing"), refused("invalid"));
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
  await assert.rejects(person.call(slot, "nothing"), refused("invalid"));
  await person.call("agents", "remove", { agent });
  await until(
    () => person.call(slot, "list").then(() => false, refused("invalid")),
    "the slot to go",
  );
});

test("the app's notes are its own file, and the person's store answers from it", async (t) => {
  const s = await open(t);
  const { person } = await s.start();
  assert.deepEqual(await person.call("store", "get", { key: "a" }), {});
  await person.call("store", "set", { key: "a", value: { b: 1 } });
  assert.deepEqual(await person.call("store", "get", { key: "a" }), { value: { b: 1 } });
  assert.deepEqual(JSON.parse(readFileSync(join(s.home, "app-notes.json"), "utf8")).a, { b: 1 });
  assert.equal(statSync(join(s.home, "app-notes.json")).mode & 0o777, 0o600);
  assert.ok(existsSync(join(s.home, "programs", "agents")));
  await assert.rejects(person.call("store", "nothing"), refused("invalid"));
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

test("the templates' listing says which came with the app: it can't be removed, and one saved under its id takes its place", async (t) => {
  const root = newFolder("agentorg-templates-");
  const s = await open(t, {
    dataFolder: join(root, "service"),
    webUrl: "http://127.0.0.1:9/mcp",
    agentsFolder: join(root, "Agents"),
  });
  const { person } = await s.start();
  type Listed = { id: string; title: string; shipped?: true };
  const all = async () =>
    (await person.call<{ templates: Listed[] }>("agents", "templates")).templates;
  const listed = async () =>
    (await all()).map(({ id, title, shipped }) => ({ id, title, shipped }));
  const [assistant] = await all();
  assert.ok(assistant);
  assert.deepEqual(await listed(), [{ id: "assistant", title: assistant.title, shipped: true }]);
  await assert.rejects(
    person.call("agents", "removeTemplate", { id: "assistant" }),
    refused("unknown"),
  );
  // A template to save takes no member it doesn't name, so what was listed is saved without
  // `shipped`.
  await assert.rejects(person.call("agents", "saveTemplate", assistant), refused("invalid"));
  const { shipped: _, ...mine } = assistant;
  await person.call("agents", "saveTemplate", { ...mine, title: "Mine" });
  assert.deepEqual(await listed(), [{ id: "assistant", title: "Mine", shipped: undefined }]);
  // Removing the saved one brings back the app's own.
  await person.call("agents", "removeTemplate", { id: "assistant" });
  assert.deepEqual(await listed(), [{ id: "assistant", title: assistant.title, shipped: true }]);
});

test("with no provider that makes, the person's computer is this one: a new one is no answer of its", async (t) => {
  const root = newFolder("agentorg-which-");
  const s = await open(t, {
    dataFolder: join(root, "service"),
    webUrl: "http://127.0.0.1:9/mcp",
    agentsFolder: join(root, "Agents"),
  });
  const { person } = await s.start();
  const { units, bases } = await person.call<{
    units: { id: string; provider: string; form: { id: string }[] }[];
    bases: { id: string; provider: string }[];
  }>("agents", "units");
  const computer = units.find((one) => one.id === "computer");
  assert.equal(
    computer?.form.some((field) => field.id === "kind"),
    false,
  );
  const { problems } = await person.call<{ problems: { field?: string; message: string }[] }>(
    "agents",
    "check",
    {
      stack: {
        base: { provider: bases[0]?.provider, creatable: "assistant" },
        units: [
          {
            provider: computer?.provider,
            unit: "computer",
            values: { kind: "new", made: "container", access: "read" },
          },
        ],
      },
    },
  );
  assert.deepEqual(
    problems.map((one) => one.message),
    ["This unit has no field kind.", "This unit has no field made."],
  );
});

test("the bundled Assistant is a computer, the web and memory, its computer left out of it while it can't be had, and its computer goes with it", async (t) => {
  const root = newFolder("agentorg-assistant-");
  const data = join(root, "service");
  const workspace = join(root, "workspace");
  mkdirSync(workspace);
  const agentsFolder = join(root, "Agents");
  const s = await open(t, { dataFolder: data, webUrl: "http://127.0.0.1:9/mcp", agentsFolder });
  const { person } = await s.start();
  type Listed = {
    id: string;
    base: { provider: string; creatable: string };
    units: { provider: string; unit: string; values?: Record<string, unknown> }[];
  };
  const listed = async () =>
    (await person.call<{ templates: Listed[] }>("agents", "templates")).templates;
  const unitsOf = async () =>
    (await listed()).map((one) => [one.id, one.units.map((unit) => unit.unit)]);
  // A template of the person's own, saved with a computer while none can be had, stays as saved.
  await person.call("agents", "saveTemplate", {
    id: "mine",
    title: "Mine",
    description: "",
    base: { provider: "AgentOrg", creatable: "assistant" },
    units: [{ provider: "Computers", unit: "computer", values: { access: "read" } }],
  });
  // No computer can be had: the Assistant the app ships is answered without one.
  assert.deepEqual(await unitsOf(), [
    ["assistant", ["web", "memory"]],
    ["mine", ["computer"]],
  ]);
  // With AgentComputer not installed, the app says how to install it, and starts nothing.
  const { units } = await person.call<{
    units: { id: string; provider: string }[];
  }>("agents", "units");
  const computers = units.find((one) => one.id === "computer")?.provider as string;
  const { bases } = await person.call<{ bases: { id: string; provider: string }[] }>(
    "agents",
    "units",
  );
  const base = { provider: bases[0]?.provider, creatable: "assistant" };
  const unit = {
    provider: computers,
    unit: "computer",
    values: { access: "read" },
  };
  const { problems } = await person.call<{ problems: { message: string }[] }>("agents", "check", {
    stack: { base, units: [unit] },
  });
  assert.match(problems[0]?.message ?? "", /npm install -g @agentorg\/computer/);
  // An untouched Assistant is refused too: its computer, this one, can't be had yet.
  await assert.rejects(
    person.call("agents", "create", { template: "assistant", name: "Too soon" }),
    /npm install -g @agentorg\/computer/,
  );
  assert.deepEqual((await person.call<{ agents: unknown[] }>("agents", "list")).agents, []);
  assert.equal(existsSync(join(data, "server.json")), false);
  // Drafted from what is answered, as the page's Create drafts, it is made from a name and a
  // purpose, with no computer.
  const [shipped] = await listed();
  const providers = new Map(units.map((one) => [one.id, one.provider]));
  const { agent: drafted } = await person.call<{ agent: string }>("agents", "create", {
    stack: {
      base,
      units: shipped?.units.map((one) => ({
        provider: providers.get(one.unit),
        unit: one.unit,
        values: one.values ?? {},
      })),
      template: "assistant",
    },
    name: "Without",
    purpose: "Looking things up.",
  });
  const without = await person.call<{
    units: { unit: string }[];
    capabilities: { id: string; plugins?: { name: string }[] }[];
  }>("agents", "get", { agent: drafted });
  assert.deepEqual(
    without.units.map((one) => one.unit),
    ["web", "memory"],
  );
  // It holds memory: the capability, with its part inside the agent to load.
  assert.deepEqual(
    without.capabilities.find((one) => one.id === "memory")?.plugins?.map((one) => one.name),
    ["memory"],
  );
  await person.call("agents", "remove", { agent: drafted });

  const reached = await startService(t, data);
  // A computer can be had now: the Assistant comes with it.
  assert.deepEqual(await unitsOf(), [
    ["assistant", ["computer", "web", "memory"]],
    ["mine", ["computer"]],
  ]);

  const { agent } = await person.call<{ agent: string }>("agents", "create", {
    template: "assistant",
    fill: [{ values: { workspace, ...NEITHER } }],
    name: "Helper",
  });
  const read = await person.call<{
    template: string;
    units: { unit: string }[];
    mcp: { slot: string }[];
    skills: { name: string }[];
    capabilities: { id: string; plugins?: { name: string }[] }[];
  }>("agents", "get", { agent });
  assert.equal(read.template, "assistant");
  assert.deepEqual(
    read.units.map((one) => one.unit),
    ["computer", "web", "memory"],
  );
  // It holds memory: the capability, with its part inside the agent to load.
  assert.deepEqual(
    read.capabilities.find((one) => one.id === "memory")?.plugins?.map((one) => one.name),
    ["memory"],
  );
  // This computer has no browser of its own, and the template asks none.
  assert.deepEqual(read.mcp.map((one) => one.slot).sort(), ["computer", "web"]);
  assert.deepEqual(read.skills.map((one) => one.name).sort(), [
    "computer",
    "files",
    "terminal",
    "web-research",
  ]);
  assert.equal((await Computer.list(reached)).length, 1);

  await person.call("agents", "remove", { agent });
  assert.equal((await Computer.list(reached)).length, 0);
  assert.ok(existsSync(workspace), "the named folder stays");

  // With no folder named, its work happens in one named for the agent.
  const { agent: untouched } = await person.call<{ agent: string }>("agents", "create", {
    template: "assistant",
    fill: [{ values: { ...NEITHER } }],
    name: "Right away",
  });
  const folder = join(agentsFolder, "Right away");
  const [computer] = await Computer.list(reached);
  assert.equal(computer?.access, "terminal");
  assert.equal(computer?.attached, true);
  assert.equal(computer?.workspace, folder);
  assert.ok(existsSync(folder));
  const shown = await person.call<{
    mcp: { slot: string; origin?: { target: string } }[];
  }>("agents", "get", { agent: untouched });
  assert.ok(
    shown.mcp.find((one) => one.slot === "computer")?.origin?.target.endsWith(`in ${folder}`),
    "the agent page says where it is",
  );
  await person.call("agents", "remove", { agent: untouched });
  assert.equal((await Computer.list(reached)).length, 0);
  assert.ok(existsSync(folder), "it's a folder someone can see, so it stays");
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
    defaultPort: 0,
    version: "0.0.0-test",
    closePackageActors,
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

test("a socket from the person reaches a computer's surfaces live, with no token in it", async (t) => {
  const root = newFolder("agentorg-live-");
  const data = join(root, "service");
  const workspace = join(root, "workspace");
  mkdirSync(workspace);
  const s = await open(t, {
    dataFolder: data,
    webUrl: "http://127.0.0.1:9/mcp",
    agentsFolder: join(root, "Agents"),
  });
  const reached = await startService(t, data);
  const { app, person } = await s.start();
  const { agent } = await person.call<{ agent: string }>("agents", "create", {
    template: "assistant",
    fill: [{ values: { workspace, ...NEITHER } }],
    name: "Watched",
  });
  type Surfaces = { surface: string; protocol: string }[];
  const units = (
    await person.call<{
      units: { instance: string; unit: string; status: { surfaces?: Surfaces } }[];
    }>("agents", "get", { agent })
  ).units;
  const computer = units.find((one) => one.unit === "computer");
  const surfaces = computer?.status.surfaces ?? [];
  assert.deepEqual(
    surfaces.map((one) => [one.surface, one.protocol]),
    [
      ["terminal", "terminal@1"],
      ["files", "files@1"],
      ["load", "metrics@1"],
      ["presence", "presence@1"],
    ],
  );
  // A page never holds a ticket: `/api` won't give one.
  await assert.rejects(
    person.call("agents", "live", {
      agent,
      instance: computer?.instance,
      surface: "terminal",
      mode: "watch",
    }),
    refused("forbidden"),
  );

  const kept = Object.values(
    JSON.parse(readFileSync(join(s.home, "programs", "computer", "instances.json"), "utf8")),
  ) as { computer?: { id: string; token: string } }[];
  const held = kept.find((one) => one.computer)?.computer as { id: string; token: string };
  const cli = readFileSync(join(s.home, "cli-token"), "utf8").trim();
  const heard: string[] = [];
  const live = async (surface: string, mode: string) => {
    const socket = new WebSocket(
      `${app.url.replace("http", "ws")}/live?agent=${agent}&instance=${computer?.instance}&surface=${surface}&mode=${mode}`,
      { headers: { Authorization: `Bearer ${cli}` } },
    );
    const frames: string[] = [];
    socket.on("message", (data) => {
      frames.push(String(data));
      heard.push(String(data));
    });
    t.after(() => socket.close());
    await until(() => frames.length > 0, "the surface to open");
    return { socket, frames };
  };

  // A terminal@1 event is one JSON frame.
  type Event = { type?: string; id?: string; by?: string; text?: string; message?: string };
  const events = (frames: string[]) => frames.map((one) => JSON.parse(one) as Event);
  const wrote = (frames: string[], text: string) =>
    events(frames).some((one) => one.type === "output" && one.text?.includes(text));

  // Watching, a person sees what the agent's command wrote.
  const watch = await live("terminal", "watch");
  assert.deepEqual(JSON.parse(watch.frames[0] as string), { op: "live", protocol: "terminal@1" });
  const run = await Computer.connect(held.id, { ...reached, accessToken: held.token });
  await run.commands.run("echo live-proof");
  await run.close();
  await until(() => wrote(watch.frames, "live-proof"), "the command to be seen");

  // Operating, a person opens a shell of their own and types into it. A service without node-pty
  // refuses the shell, and the rest isn't shown here.
  const shell = await live("terminal", "operate");
  shell.socket.send(JSON.stringify({ type: "open", columns: 80, rows: 24 }));
  const opened = () =>
    events(shell.frames).find(
      (one) => one.type === "refused" || (one.type === "start" && one.by === "person"),
    );
  await until(() => opened() !== undefined, "the shell to open, or to be refused");
  const answer = opened();
  if (answer?.type === "start") {
    const typed = { type: "input", id: answer.id, text: "echo shell-$((40+2))\n" };
    shell.socket.send(JSON.stringify(typed));
    await until(() => wrote(shell.frames, "shell-42"), "the shell to answer");
  } else assert.match(answer?.message ?? "", /node-pty/);
  for (const secret of [reached.apiKey, held.token])
    assert.ok(!heard.some((one) => one.includes(secret)), "no token reaches the page");
  await person.call("agents", "remove", { agent });
});

/**
 * A saved copy of what the model is told, in test/told: a change of words shows as a diff here.
 * With WRITE_TOLD=1 the copy is written instead, for a change that is meant.
 */
function matchesSaved(name: string, text: string) {
  // From dist/test, the sources' test folder.
  const file = new URL(`../../test/told/${name}`, import.meta.url);
  if (process.env.WRITE_TOLD === "1") writeFileSync(file, text);
  assert.equal(
    text,
    readFileSync(file, "utf8"),
    `${name} changed: if that is meant, run with WRITE_TOLD=1`,
  );
}

test("an agent made from the Assistant template, with nothing mounted, is told the saved words and offered the saved functions, by its conversation's own loop", async (t) => {
  const root = newFolder("agentorg-told-");
  const data = join(root, "data");
  const workspace = join(root, "work");
  mkdirSync(workspace);
  await startService(t, data);
  // The model, scripted: one reply. What each request is told is kept.
  const fake = await fakeOpenAI();
  const told: string[] = [];
  const offered: unknown[] = [];
  const s = await open(
    t,
    { dataFolder: data, webUrl: "http://127.0.0.1:9/mcp", agentsFolder: join(root, "Agents") },
    async (request) => {
      if (!request.url.endsWith("/responses")) return fake.handle(request);
      const body = (await request.clone().json()) as { instructions: string; tools?: unknown[] };
      told.push(body.instructions);
      offered.push(body.tools ?? []);
      const sent = { type: "function_call", call_id: "s1", name: "send" };
      fake.script({
        events: [
          completed(
            told.length === 1 ? [{ ...sent, arguments: '{"message":1,"text":"Hello."}' }] : [],
          ),
        ],
      });
      return fake.handle(request);
    },
  );
  const { person } = await s.start();
  const { authorizeUrl } = await person.call<{ authorizeUrl: string }>("login", "start", {
    redirectUri: "http://127.0.0.1:4321/oauth/chatgpt",
  });
  await person.call("login", "complete", { callbackUrl: await fake.authorize(authorizeUrl) });
  const { agent } = await person.call<{ agent: string }>("agents", "create", {
    template: "assistant",
    fill: [{ values: { workspace, ...NEITHER } }],
    name: "Told",
    purpose: "Checks what it is told.",
  });
  const slot = await chatSlot(person, agent);
  await until(
    () =>
      person.call(slot, "list").then(
        () => true,
        () => false,
      ),
    "the chat to be exposed",
  );
  await person.call(slot, "send", { text: "Hi!" });
  await until(() => told.length >= 1, "the agent to be asked");
  await until(
    async () => (await person.call<{ state: string }>(slot, "state")).state === "idle",
    "the turn to end",
  );
  // Its workspace is this test's own folder, said as <root>. The functions it is offered are
  // saved beside what it is told, as each tool's whole description.
  matchesSaved("assistant.txt", (told[0] ?? "").replaceAll(root, "<root>"));
  matchesSaved(
    "assistant-tools.txt",
    `${JSON.stringify(offered[0] ?? [], null, 2).replaceAll(root, "<root>")}\n`,
  );
  await person.call("agents", "remove", { agent });
});

test("an Assistant made empty with the assistant template mounted is told and offered what one made as the first start makes it is, but its computer and web said as mounted", async (t) => {
  const root = newFolder("agentorg-assistant-");
  const data = join(root, "data");
  const workspace = join(root, "work");
  mkdirSync(workspace);
  await startService(t, data);
  // The model, scripted: no reply. What each request is told and offered is kept.
  const fake = await fakeOpenAI();
  type Tool = { name: string };
  const asked: { instructions: string; tools: Tool[] }[] = [];
  const s = await open(
    t,
    { dataFolder: data, webUrl: "http://127.0.0.1:9/mcp", agentsFolder: join(root, "Agents") },
    async (request) => {
      if (!request.url.endsWith("/responses")) return fake.handle(request);
      const body = (await request.clone().json()) as { instructions: string; tools?: Tool[] };
      asked.push({ instructions: body.instructions, tools: body.tools ?? [] });
      fake.script({ events: [completed([])] });
      return fake.handle(request);
    },
  );
  const { person, ran } = await s.start();
  const { management } = ran as NonNullable<typeof ran>;
  const { authorizeUrl } = await person.call<{ authorizeUrl: string }>("login", "start", {
    redirectUri: "http://127.0.0.1:4321/oauth/chatgpt",
  });
  await person.call("login", "complete", { callbackUrl: await fake.authorize(authorizeUrl) });
  // As the first start makes it: the Assistant template's computer, web and memory, then its control
  // unit.
  const { agent: units } = await person.call<{ agent: string }>("agents", "create", {
    template: "assistant",
    fill: [{ values: { workspace, ...NEITHER } }],
    name: "Ada",
  });
  await person.call("agents", "addUnit", {
    agent: units,
    unit: { provider: management, unit: "control", values: FIRST_CONTROL },
  });
  // Made empty, then the template mounted, given the same computer.
  const { agent: mounts } = await person.call<{ agent: string }>("agents2", "create", {
    name: "Bea",
  });
  const made = await person.call<{ mounted?: string }>("agents2", "mount", {
    agent: mounts,
    provider: management,
    capability: "assistant",
    arguments: { computer: { workspace, ...NEITHER } },
  });
  assert.ok(made.mounted, JSON.stringify(made));
  /** What its first message's first request is told and offered. */
  const firstAsked = async (agent: string) => {
    const before = asked.length;
    const slot = await chatSlot(person, agent);
    await until(
      () =>
        person.call(slot, "list").then(
          () => true,
          () => false,
        ),
      "the chat to be exposed",
    );
    await person.call(slot, "send", { text: "Hi!" });
    await until(() => asked.length > before, "the agent to be asked");
    await until(
      async () => (await person.call<{ state: string }>(slot, "state")).state === "idle",
      "the turn to end",
    );
    const one = asked[before] as (typeof asked)[number];
    return { ...one, instructions: one.instructions.replaceAll(root, "<root>") };
  };
  const byUnits = await firstAsked(units);
  const byMounts = await firstAsked(mounts);
  // Told the same, memory's section too, but what is said as mounted: memory in both, and in the
  // mounted one the computer and the web, which its settings name though their provider is outside
  // the agent.
  const marks = /^- (memory|computer|web) \(([^)]*?), mounted\)/gm;
  assert.deepEqual(
    [...byMounts.instructions.matchAll(marks)].map((one) => one[1]),
    ["memory", "computer", "web"],
  );
  assert.deepEqual(
    [...byUnits.instructions.matchAll(marks)].map((one) => one[1]),
    ["memory"],
  );
  const unmarked = (told: string) => told.replace(marks, "- $1 ($2)");
  assert.equal(unmarked(byMounts.instructions), unmarked(byUnits.instructions));
  assert.match(byUnits.instructions, /^## Memory$/m);
  // Offered the same functions, memory's too.
  assert.deepEqual(byMounts.tools, byUnits.tools);
  assert.ok(byUnits.tools.some((one) => one.name === "memory__edit"));
  for (const agent of [units, mounts]) await person.call("agents", "remove", { agent });
});

test("an agent holding control, with memory mounted beside it, is told the saved words and offered the saved functions: what it can mount, with what it holds said as mounted", async (t) => {
  // The model, scripted: no reply. What each request is told and offered is kept.
  const fake = await fakeOpenAI();
  const asked: { instructions: string; tools: unknown[] }[] = [];
  const s = await open(t, undefined, async (request) => {
    if (!request.url.endsWith("/responses")) return fake.handle(request);
    const body = (await request.clone().json()) as { instructions: string; tools?: unknown[] };
    asked.push({ instructions: body.instructions, tools: body.tools ?? [] });
    fake.script({ events: [completed([])] });
    return fake.handle(request);
  });
  const { person, ran } = await s.start();
  const { agents: executor } = ran as NonNullable<typeof ran>;
  const { authorizeUrl } = await person.call<{ authorizeUrl: string }>("login", "start", {
    redirectUri: "http://127.0.0.1:4321/oauth/chatgpt",
  });
  await person.call("login", "complete", { callbackUrl: await fake.authorize(authorizeUrl) });
  // The agents' executor offers what it will: the agent is told all of it.
  await until(async () => {
    const { capabilities } = await person.call<{
      capabilities: { provider: string; id: string }[];
    }>("agents", "capabilities");
    return ["memory", "control"].every((id) =>
      capabilities.some((one) => one.provider === executor && one.id === id),
    );
  }, "the agents' executor to offer memory and control");
  const agent = await createAssistant(person, "Holder", "Checks what it is told it can mount.");
  // Control takes its unit's answers: at least a template its agents can be made from.
  for (const capability of ["control", "memory"]) {
    const made = await person.call<{ mounted?: string }>("agents", "mount", {
      agent,
      provider: executor,
      capability,
      arguments: capability === "control" ? { templates: ["assistant"] } : {},
    });
    assert.ok(made.mounted, capability);
  }
  const slot = await chatSlot(person, agent);
  await until(
    () =>
      person.call(slot, "list").then(
        () => true,
        () => false,
      ),
    "the chat to be exposed",
  );
  await person.call(slot, "send", { text: "Hi!" });
  await until(() => asked.length >= 1, "the agent to be asked");
  await until(
    async () => (await person.call<{ state: string }>(slot, "state")).state === "idle",
    "the turn to end",
  );
  const [first] = asked;
  // What it can mount, with control and memory said as mounted, and the functions that mount.
  assert.match(first?.instructions ?? "", /^- control \(Control, mounted\): /m);
  assert.match(first?.instructions ?? "", /^- memory \(Memory, mounted\): /m);
  matchesSaved("assistant-control.txt", (first?.instructions ?? "").replaceAll(s.home, "<home>"));
  matchesSaved(
    "assistant-control-tools.txt",
    `${JSON.stringify(first?.tools ?? [], null, 2).replaceAll(s.home, "<home>")}\n`,
  );
  await person.call("agents", "remove", { agent });
});

/** The MCP provider's test server: a local MCP server with an `echo` and an `env` tool. */
const MCP_SERVER = {
  command: process.execPath,
  args: [
    join(
      dirname(fileURLToPath(import.meta.url)),
      "../../../coordinator/mcp/dist/test/fixtures/server.js",
    ),
  ],
};

test("two MCP servers mounted on a running agent are both offered their functions, and one unmounted is no longer, with no restart; a server's secret isn't in management's records, and the server has it again after a restart", async (t) => {
  // The model, scripted: each request answered in turn. What each offers, and its input, are kept.
  const fake = await fakeOpenAI();
  const offered: string[][] = [];
  const inputs: { type: string; call_id?: string; output?: string }[][] = [];
  const answers: object[][] = [];
  const s = await open(t, undefined, async (request) => {
    if (!request.url.endsWith("/responses")) return fake.handle(request);
    const body = (await request.clone().json()) as {
      tools?: { name: string }[];
      input: (typeof inputs)[number];
    };
    offered.push((body.tools ?? []).map((one) => one.name));
    inputs.push(body.input);
    fake.script({ events: [completed((answers.shift() ?? []) as never)] });
    return fake.handle(request);
  });
  let { person, ran } = await s.start();
  const { mcp } = ran as NonNullable<typeof ran>;
  assert.ok(mcp);
  const { authorizeUrl } = await person.call<{ authorizeUrl: string }>("login", "start", {
    redirectUri: "http://127.0.0.1:4321/oauth/chatgpt",
  });
  await person.call("login", "complete", { callbackUrl: await fake.authorize(authorizeUrl) });
  const agent = await createAssistant(person, "Toolsmith");
  const mount = async (slot: string, more: object = {}) => {
    const made = await person.call<{ mounted?: string }>("agents2", "mount", {
      agent,
      provider: mcp,
      capability: "command",
      arguments: { ...MCP_SERVER, slot, ...more },
    });
    assert.ok(made.mounted, JSON.stringify(made));
    return made.mounted;
  };
  const alpha = await mount("alpha");
  const beta = await mount("beta", { environment: "AGENTORG_TEST_GIVEN=kept-secret-1" });
  // Each says it is mounted once its server is up, as its provider says.
  const states = async () =>
    (await person.call<{ mounted: { state?: string }[] }>("agents2", "get", { agent })).mounted.map(
      (one) => one.state,
    );
  await until(async () => (await states()).join() === "mounted,mounted", "both servers to be up");
  let slot = await chatSlot(person, agent);
  const turn = async (text: string) => {
    const from = offered.length;
    await until(
      () =>
        person.call(slot, "list").then(
          () => true,
          () => false,
        ),
      "the chat to answer",
    );
    await person.call(slot, "send", { text });
    await until(() => offered.length > from, "the agent to be asked");
    await until(
      async () => (await person.call<{ state: string }>(slot, "state")).state === "idle",
      "the turn to end",
    );
    return offered[from] as string[];
  };
  const both = await turn("Hi!");
  for (const name of ["alpha__echo", "beta__echo"]) assert.ok(both.includes(name), name);
  // One taken off, with no restart: its functions go from the next message.
  await person.call("agents2", "unmount", { agent, mounted: alpha });
  const left = await turn("Still there?");
  assert.ok(!left.some((name) => name.startsWith("alpha__")), left.join());
  assert.ok(left.includes("beta__echo"));
  // Its secret went to the provider only.
  const records = join(s.home, "programs", "management", "manager.json");
  assert.ok(!readFileSync(records, "utf8").includes("kept-secret-1"));
  // After a restart, the server is there again, with its secret.
  await s.stop();
  ({ person } = await s.start());
  slot = await chatSlot(person, agent);
  await until(async () => (await states()).join() === "mounted", "the server to be up again");
  answers.push([
    {
      type: "function_call",
      call_id: "e1",
      name: "beta__env",
      arguments: JSON.stringify({ name: "AGENTORG_TEST_GIVEN" }),
    },
  ]);
  await turn("What is it?");
  const said = inputs
    .flat()
    .find((item) => item.type === "function_call_output" && item.call_id === "e1")?.output;
  assert.match(String(said), /kept-secret-1/);
  await person.call("agents", "remove", { agent });
});

test("the person, the agent itself and another program each mount memory on a running agent through management and take it off; the agent mounts it through its control, which reaches management's tools once mounted, and the lines outlast each and a restart", async (t) => {
  // The model, scripted: each of the agent's requests answered in turn, nothing once those run out.
  // What each request is told, and its input, are kept.
  const fake = await fakeOpenAI();
  const told: string[] = [];
  const inputs: { type: string; call_id?: string; output?: string }[][] = [];
  const answers: object[][] = [];
  const s = await open(t, undefined, async (request) => {
    if (!request.url.endsWith("/responses")) return fake.handle(request);
    const body = (await request.clone().json()) as {
      instructions: string;
      input: (typeof inputs)[number];
    };
    told.push(body.instructions);
    inputs.push(body.input);
    fake.script({ events: [completed((answers.shift() ?? []) as never)] });
    return fake.handle(request);
  });
  let { person, app, ran } = await s.start();
  const { agents: executor, management } = ran as NonNullable<typeof ran>;
  assert.ok(executor && management);
  const { authorizeUrl } = await person.call<{ authorizeUrl: string }>("login", "start", {
    redirectUri: "http://127.0.0.1:4321/oauth/chatgpt",
  });
  await person.call("login", "complete", { callbackUrl: await fake.authorize(authorizeUrl) });
  const agent = await createAssistant(person, "Keeper");
  const made = app.hub.state.createActor(PERSON, {
    name: "Another program",
    bindings: [{ slot: "agents", provider: management, export: "agents" }],
  });
  const joinProgram = async (hubUrl: string) => {
    const joined = await connect({
      hubUrl,
      actorId: made.actorId,
      credential: made.credential as string,
      slots: { agents },
    });
    t.after(() => joined.close());
    await until(() => joined.slots.agents.bound, "the program's binding");
    return joined.slots.agents.call;
  };
  let program = await joinProgram(app.hubUrl);
  type Mounted = { mounted?: { mounted: string; capability: string; by: string }[] };
  const memory = { agent, provider: executor, capability: "memory", arguments: {} };
  /** The tree as the person and the program read it: the same, whoever asks. */
  const tree = async () => {
    const byPerson = (await person.call<Mounted>("agents", "get", { agent })).mounted;
    const byProgram = (await program.get({ agent })).mounted;
    assert.deepEqual(byProgram, byPerson);
    return (byPerson ?? []).map(({ capability, by }) => `${capability} by ${by}`);
  };
  const idOf = async (capability: string) =>
    (await person.call<Mounted>("agents", "get", { agent })).mounted?.find(
      (one) => one.capability === capability,
    )?.mounted as string;
  /** Whether management's tools are exposed to the agent at control, and never its agents@1. */
  const reaches = async () => {
    const { bindings } = await person.call<{
      bindings: { consumer: string; slot: string; provider: string; export: string }[];
    }>("bindings", "list", { actor: agent });
    const theirs = bindings.filter((b) => b.consumer === agent && b.provider === management);
    assert.ok(!theirs.some((b) => b.slot === "agents"), "agents@1 is exposed to the agent");
    return theirs.some((b) => b.slot === "control" && b.export === "tools");
  };
  const slot = await chatSlot(person, agent);
  await until(
    () =>
      person.call(slot, "list").then(
        () => true,
        () => false,
      ),
    "the chat to be exposed",
  );
  /** Send a message and wait for its turn to end; what its first request was told. */
  const turn = async (text: string) => {
    const from = told.length;
    await person.call(slot, "send", { text });
    await until(() => told.length > from, "the agent to be asked");
    await until(
      async () => (await person.call<{ state: string }>(slot, "state")).state === "idle",
      "the turn to end",
    );
    return told[from] as string;
  };
  /** What a call of the agent's returned, by its id, as the model was next sent it. */
  const output = (id: string) =>
    inputs.flat().find((item) => item.type === "function_call_output" && item.call_id === id)
      ?.output;
  const call = (id: string, name: string, args: object) => ({
    type: "function_call",
    call_id: id,
    name,
    arguments: JSON.stringify(args),
  });
  const line = /- \[1\] The person is called Sam\. \(\d{4}-\d{2}-\d{2}\)/;
  const mounted = async (by: string, mount: () => Promise<unknown>) => {
    const result = (await mount()) as { mounted?: string };
    assert.ok(result.mounted, `${by}: ${JSON.stringify(result)}`);
    return result.mounted;
  };

  // The person mounts control, which reaches management's tools for as long as it is mounted.
  assert.equal(await reaches(), false);
  await mounted("person", () =>
    person.call("agents", "mount", {
      ...memory,
      capability: "control",
      arguments: { templates: ["assistant"] },
    }),
  );
  assert.equal(await reaches(), true);

  // The person mounts memory; told "Call me Sam.", the agent writes it down.
  const byPerson = await mounted("person", () => person.call("agents", "mount", memory));
  assert.deepEqual(await tree(), ["control by person", "memory by person"]);
  answers.push([call("m1", "memory__edit", { action: "add", text: "The person is called Sam." })]);
  await turn("Call me Sam.");
  assert.match(await turn("What's my name?"), line);
  // Taken off by the person, it tells the agent nothing.
  await person.call("agents", "unmount", { agent, mounted: byPerson });
  assert.deepEqual(await tree(), ["control by person"]);
  assert.doesNotMatch(await turn("Still there?"), line);

  // The agent mounts it itself, through its control: it lists what it may mount, and mounts it.
  answers.push(
    [call("l1", "control__capability_list", {})],
    [call("c1", "control__capability_mount", { provider: executor, capability: "memory" })],
  );
  await turn("Remember things for me from now on.");
  const listed = JSON.parse(output("l1") ?? "{}") as { capabilities?: { id: string }[] };
  assert.ok(
    listed.capabilities?.some((one) => one.id === "memory"),
    output("l1"),
  );
  assert.match(output("c1") ?? "", /"mounted":"mnt_/);
  assert.deepEqual(await tree(), ["control by person", `memory by ${agent}`]);
  assert.match(await turn("Remember me?"), line);
  // And takes it off itself.
  answers.push([call("u1", "control__capability_unmount", { mounted: await idOf("memory") })]);
  await turn("Forget all that.");
  assert.equal(output("u1"), "{}");
  assert.deepEqual(await tree(), ["control by person"]);

  // Another program mounts it, and the app starts again: it is still mounted, the line told, and
  // control still reaches management.
  await mounted(made.actorId, () => program.mount(memory));
  assert.deepEqual(await tree(), ["control by person", `memory by ${made.actorId}`]);
  await s.stop();
  ({ person, app, ran } = await s.start());
  program = await joinProgram(app.hubUrl);
  const again = await chatSlot(person, agent);
  assert.equal(again, slot);
  await until(
    () =>
      person.call(slot, "list").then(
        () => true,
        () => false,
      ),
    "the chat to be exposed again",
  );
  assert.deepEqual(await tree(), ["control by person", `memory by ${made.actorId}`]);
  assert.match(await turn("And now?"), line);
  assert.equal(await reaches(), true);
  await program.unmount({ agent, mounted: await idOf("memory") });
  assert.deepEqual(await tree(), ["control by person"]);
  // Control taken off, it reaches management no more.
  await person.call("agents", "unmount", { agent, mounted: await idOf("control") });
  assert.deepEqual(await tree(), []);
  assert.equal(await reaches(), false);
  // Removed with memory mounted on it, the agent goes, and memory with it.
  await mounted("person", () => person.call("agents", "mount", memory));
  await person.call("agents", "remove", { agent });
  const { agents: left } = await person.call<{ agents: { agent: string }[] }>("agents", "list");
  assert.ok(!left.some((one) => one.agent === agent));
});

test("the person's get and the agent's capability_list give one tree of what the agent is made of: a capability, the child it mounted and the plugin it loaded, with what each added", async (t) => {
  const fake = await fakeOpenAI();
  const inputs: { type: string; call_id?: string; output?: string }[][] = [];
  const answers: object[][] = [];
  // A capability that loads a plugin, which gives the model a function, and mounts a child.
  function nestWatcher(ctx: Context) {
    ctx.tools.register({
      name: "look",
      description: "Look in the nest.",
      parameters: { type: "object" },
      run: async () => ({ output: "Empty.", ok: true }),
    });
  }
  const nest: AgentPlugin = {
    name: "nest",
    title: "Nest",
    inject: ["capabilities", "tools"],
    async apply(ctx: Context) {
      ctx.plugin(nestWatcher);
      await ctx.capabilities.mount({
        name: "nest-child",
        title: "Nest child",
        inject: [],
        apply() {},
      });
    },
  };
  const carried = [
    {
      plugin: nest,
      offer: {
        id: "nest",
        title: "Nest",
        description: "A nest, for a test.",
        arguments: { type: "object" as const, properties: {} },
      },
    },
  ];
  const s = await open(
    t,
    undefined,
    async (request) => {
      if (!request.url.endsWith("/responses")) return fake.handle(request);
      const body = (await request.clone().json()) as { input: (typeof inputs)[number] };
      inputs.push(body.input);
      fake.script({ events: [completed((answers.shift() ?? []) as never)] });
      return fake.handle(request);
    },
    { carried },
  );
  const { person, ran } = await s.start();
  const { agents: executor } = ran as NonNullable<typeof ran>;
  const { authorizeUrl } = await person.call<{ authorizeUrl: string }>("login", "start", {
    redirectUri: "http://127.0.0.1:4321/oauth/chatgpt",
  });
  await person.call("login", "complete", { callbackUrl: await fake.authorize(authorizeUrl) });
  const agent = await createAssistant(person, "Nester");
  // Control takes its unit's answers: at least a template its agents can be made from.
  for (const capability of ["control", "nest"]) {
    const made = await person.call<{ mounted?: string }>("agents", "mount", {
      agent,
      provider: executor,
      capability,
      arguments: capability === "control" ? { templates: ["assistant"] } : {},
    });
    assert.ok(made.mounted, capability);
  }
  const slot = await chatSlot(person, agent);
  await until(
    () =>
      person.call(slot, "list").then(
        () => true,
        () => false,
      ),
    "the chat to be exposed",
  );
  // The agent reads its own tree through its control.
  answers.push([
    { type: "function_call", call_id: "l1", name: "control__capability_list", arguments: "{}" },
  ]);
  await person.call(slot, "send", { text: "What are you made of?" });
  await until(
    () =>
      inputs.flat().some((item) => item.type === "function_call_output" && item.call_id === "l1"),
    "the agent to read its tree",
  );
  await until(
    async () => (await person.call<{ state: string }>(slot, "state")).state === "idle",
    "the turn to end",
  );
  const output = inputs
    .flat()
    .find((item) => item.type === "function_call_output" && item.call_id === "l1")?.output;
  type Part = { name: string; parent?: string; kind?: string; added?: { functions: string[] } };
  const byAgent = (JSON.parse(output ?? "{}") as { composition?: Part[] }).composition;
  const byPerson = (await person.call<{ composition?: Part[] }>("agents", "get", { agent }))
    .composition;
  // One tree, whoever reads it.
  assert.deepEqual(byAgent, byPerson);
  const parts = new Map((byPerson ?? []).map((one) => [one.name.replace(/-\d+$/, "-#"), one]));
  assert.deepEqual(
    [...parts.keys()].filter((name) => name.startsWith("nest") || name === "control"),
    ["control", "nest", "nest-watcher-#", "nest-child"],
  );
  assert.equal(parts.get("nest-watcher-#")?.kind, "plugin");
  assert.equal(parts.get("nest-watcher-#")?.parent, "nest");
  assert.equal(parts.get("nest-child")?.parent, "nest");
  assert.equal(parts.get("nest-child")?.kind, undefined);
  // What the plugin gave the model is its own, offered under its capability's name.
  assert.deepEqual(parts.get("nest-watcher-#")?.added?.functions, ["nest__look"]);
  // Control's are management's tools at control, which connections offers: control adds none.
  assert.ok(parts.get("connections")?.added?.functions.includes("control__capability_list"));
  assert.deepEqual(parts.get("control")?.added?.functions, []);
});

test("a computer mounted on agents@2 gives the agent and the person what the same answers give as a unit, through management: its capability's title, slots, surfaces and views, its skills, its connection and the same functions, and its terminal opens live; unmounted, all of it goes", async (t) => {
  const root = newFolder("agentorg-mount-");
  const data = join(root, "service");
  const workspace = join(root, "workspace");
  mkdirSync(workspace);
  const s = await open(t, {
    dataFolder: data,
    webUrl: "http://127.0.0.1:9/mcp",
    agentsFolder: join(root, "Agents"),
  });
  await startService(t, data);
  const { person, app } = await s.start();
  const answers = { workspace, access: "terminal", ...NEITHER };
  type Held = {
    id: string;
    from?: string;
    actor?: string;
    person?: { capability: string; operations: Record<string, string> };
  };
  type Got = {
    capabilities?: Held[];
    skills: { name: string }[];
    mcp: { slot: string; origin?: { kind?: string; target?: string } }[];
  };
  // As a unit, on agents@1.
  const [assistant] = (
    await person.call<{ creatables: { provider: string; id: string }[] }>("agents", "creatable")
  ).creatables;
  const units = (
    await person.call<{ units: { id: string; provider: string }[] }>("agents", "units")
  ).units;
  const computers = units.find((one) => one.id === "computer")?.provider;
  const byUnit = (
    await person.call<{ agent: string }>("agents", "create", {
      stack: {
        base: { provider: assistant?.provider, creatable: assistant?.id },
        units: [{ provider: computers, unit: "computer", values: answers }],
      },
      name: "By a unit",
    })
  ).agent;
  // The same answers, mounted on an agent made empty on agents@2.
  const byMount = (
    await person.call<{ agent: string }>("agents2", "create", { name: "By a mount" })
  ).agent;
  const offered = (
    await person.call<{ capabilities: { id: string; provider: string }[] }>(
      "agents2",
      "capabilities",
    )
  ).capabilities;
  const computer = offered.find((one) => one.id === "computer");
  assert.equal(computer?.provider, computers);
  const made = await person.call<{ mounted?: string }>("agents2", "mount", {
    agent: byMount,
    provider: computers,
    capability: "computer",
    arguments: answers,
  });
  assert.ok(made.mounted, JSON.stringify(made));
  // get says how it stands, as its provider says it: mounted once its connections are up.
  await until(
    async () =>
      (await person.call<{ mounted: { state?: string }[] }>("agents2", "get", { agent: byMount }))
        .mounted[0]?.state === "mounted",
    "the mounted computer to be said mounted",
  );
  const got = (agent: string) => person.call<Got>("agents2", "get", { agent });
  const [unitGot, mountGot] = [await got(byUnit), await got(byMount)];
  const held = (one: Got) => one.capabilities?.find(({ id }) => id === "computer");
  const own = (one: Held | undefined) => {
    const { from: _, actor: __, person: ___, ...rest } = one ?? { id: "" };
    return rest;
  };
  // The capability the page draws: the same title, slots, surfaces, views and fixed rows.
  assert.ok(held(unitGot));
  assert.deepEqual(own(held(mountGot)), own(held(unitGot)));
  // The same skills given to the agent, and the same connection, from the same provider.
  assert.deepEqual(
    mountGot.skills.map(({ name }) => name),
    unitGot.skills.map(({ name }) => name),
  );
  const connected = (one: Got) =>
    one.mcp.map(({ slot, origin }) => [slot, origin?.kind, origin?.target]);
  assert.deepEqual(connected(mountGot), connected(unitGot));
  // The same functions, listed through the person's own slot to each one's connection.
  const listed = async (one: Got) =>
    (
      await person.call<{ tools: unknown[] }>(
        held(one)?.person?.operations.computer as string,
        "list",
      )
    ).tools;
  assert.deepEqual(await listed(mountGot), await listed(unitGot));
  // Its terminal opens live, as the page opens it: by the agent and what its capability is from.
  const cli = readFileSync(join(s.home, "cli-token"), "utf8").trim();
  const socket = new WebSocket(
    `${app.url.replace("http", "ws")}/live?agent=${byMount}&instance=${held(mountGot)?.from}&surface=terminal&mode=watch`,
    { headers: { Authorization: `Bearer ${cli}` } },
  );
  const frames: string[] = [];
  socket.on("message", (data) => frames.push(String(data)));
  t.after(() => socket.close());
  await until(() => frames.length > 0, "the mounted computer's terminal to open");
  assert.deepEqual(JSON.parse(frames[0] as string), { op: "live", protocol: "terminal@1" });
  socket.close();
  // Unmounted, with no restart: its capability, its skills and its connection go.
  await person.call("agents2", "unmount", { agent: byMount, mounted: made.mounted });
  const after = await got(byMount);
  assert.equal(held(after), undefined);
  assert.deepEqual(after.skills, []);
  assert.deepEqual(after.mcp, []);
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
    defaultPort: 0,
    version: "0.0.0-test",
    closePackageActors,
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
