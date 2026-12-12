// What an agent is made of: its capabilities, the templates it is made from and a computer's
// surfaces, as the person, the agent itself and other programs reach them.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { Computer } from "@agentorg/computer-sdk";
import { PERSON } from "@agentorg/hub";
import { agents } from "@agentorg/interfaces";
import { connect } from "@agentorg/sdk/client";
import type { AgentPlugin } from "assistant/plugins";
import { completed, fakeOpenAI } from "chatgpt/fake-openai";
import type { Context } from "cordis";
import WebSocket from "ws";
import { FIRST_CONTROL } from "../src/programs.ts";
import {
  chatSlot,
  createAssistant,
  newFolder,
  open,
  type Person,
  startService,
  until,
} from "./programs-kit.ts";

/** This machine's screen and the person's own browser are never a test's: off, whatever is ready. */
const NEITHER = { screen: "off", ownBrowser: "none" };
const refused = (code: string) => (error: unknown) => (error as { code?: string }).code === code;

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
  assert.equal(statSync(join(s.home, "programs", "agent-state.db")).mode & 0o777, 0o600);
  assert(!existsSync(join(s.home, "programs", "agents")));
  await assert.rejects(person.call("store", "nothing"), refused("invalid"));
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
  const { placement: executor } = ran as NonNullable<typeof ran>;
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
  const { placement: executor, management } = ran as NonNullable<typeof ran>;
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
  const { placement: executor } = ran as NonNullable<typeof ran>;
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
  type Part = {
    name: string;
    state?: string;
    parent?: string;
    kind?: string;
    added?: { functions: string[] };
  };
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
  // Every agent holds its summary, mounted, after its model and its connections.
  assert.deepEqual(
    (byPerson ?? [])
      .filter(({ name }) => ["model", "connections", "summary"].includes(name))
      .map(({ name, state }) => `${name}: ${state}`),
    ["model: mounted", "connections: mounted", "summary: mounted"],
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
