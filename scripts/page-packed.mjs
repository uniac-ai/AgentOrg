#!/usr/bin/env node
// The page of the published package, in a browser, as a person meets it first: @agentorg/cli
// packed and installed from its tarball into an empty folder, as the packed smoke installs it; the
// installed package's own app started on a fresh home, serving the frontend it carries; a browser
// signed in by the installed `agentorg open`; and the page walked by its names and words, in
// Playwright's headless shell. No other run opens this page: the shell's browser tests open the
// workspace's build over a stand-in server, and the smoke asks the real core for status codes.
//
// What fails the run, each a step:
//   1. the browser at the sign-in address ends signed in, with the page's frame drawn;
//   2. the page loads under the real core's headers with no uncaught error, no failed or refused
//      request for its own files, nothing asked of another machine, and no content-security-policy
//      violation but its own script's try at eval, which is noted;
//   3. "Sign in with ChatGPT" on the page completes: the press leads to OpenAI's authorize
//      address, which is answered here, and the page's own callback finishes it;
//   4. Create makes an agent from a name and a purpose typed by keys, shown in Team as running;
//   5. a message typed and sent to that agent is answered, the reply drawn in its conversation;
//   6. the computer's form is drawn as AgentComputer's connector gives it: each field with its
//      label, as its kind, each choice of a choice field offered;
//   7. a clean end: the app closed, the browser closed, the work folder gone.
// What the browser sees go wrong on the page later fails the step it was seen in, as it fails
// step 2, and the walk goes on, so one red run also says whether the rest works. A step whose own
// expectation isn't met ends the walk there.
//
// What it only notes, each on a line that starts `noted:`, and never fails on: whether the first
// screen is empty or shows a first agent, once the core has had the time to make a fresh home's
// first agent, and how long after the app's start the core listed that agent and the page showed
// its conversation; that the page's own script tries eval as it loads, which the core's policy
// refuses; whether the page shows a version; which template the agent was made from, what the
// Create card said, and how long after Create's press the agent's row was in Team.
//
// What it does not prove: `agentorg`'s own start, which the smoke runs. The command line can't be
// given a model, so the app is started here from the installed package's `startApp` as cli.js
// starts it, with two stand-ins. ChatGPT's requests leave through the agent provider's tests' fake
// of OpenAI, in this process, so nothing reaches OpenAI. Nor a computer: no AgentComputer runs
// here and none is found, as for a person who has none, so no container is made. The web unit
// discovers an empty tool list over loopback, so its availability never depends on Exa.
//
// Nothing of this machine's account is looked at. The app, `agentorg` and the browser run with HOME
// set to a folder of their own, the app with no AgentComputer on its PATH, and its port is any free
// one, never the person's 7731. The sign-in address goes from the installed `agentorg open` to a
// stand-in for the browser opener, first on that one command's PATH, which keeps it in a file only
// its owner reads; it is never printed.
//
// Run after `npm run build`. With PAGE_PACKED_SHOTS=<folder>, the work folder is made in that
// folder and a failed step leaves a picture of the page there.
import { execFile, spawnSync } from "node:child_process";
import { once } from "node:events";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { chromium } from "@playwright/test";

/**
 * Every name, role and word this script looks for on the page, each under the key a failure names
 * it by: a change of the page's words is one edit here. Each is found as a person finds it, by its
 * role and name or by the words drawn, never by a class or a test id. One that takes arguments is
 * named from them. `holding` is words drawn inside it; `first` takes the first of several.
 */
const PAGE = {
  // The frame every page is drawn in, and what is drawn in its place in a tab not signed in.
  frame: { role: "navigation", name: "Main" },
  signedOut: { role: "main", name: "Signed out" },
  // The page inside the frame.
  place: { role: "main" },
  // The first screen, Chat: with an agent there, its conversation is open on it.
  aConversation: { role: "region", name: /^Conversation with /, first: true },
  conversationWith: (agent) => ({ role: "region", name: `Conversation with ${agent}` }),
  // What is left to set up, across the top: the model account, and the way in.
  setUp: { role: "region", name: "Set up" },
  continueWithChatGPT: { role: "button", name: "Continue with ChatGPT" },
  // Settings, a window over the page: its sections, and the account in the one named for it.
  settings: { role: "button", name: "Settings" },
  settingsWindow: { role: "dialog", name: "Settings" },
  sections: { role: "navigation", name: "Settings" },
  section: { role: "button" },
  sectionShown: (section) => ({ role: "region", name: section }),
  account: { role: "button", name: "Account" },
  chatGPTAccount: { role: "region", name: "ChatGPT" },
  close: { role: "button", name: "Close" },
  // Team: the agents, each a row that says how its agent stands, and the way to make one.
  team: { role: "button", name: "Team" },
  teamList: { role: "region", name: "Team" },
  newAgent: { role: "button", name: "Create", first: true },
  agents: { role: "list", name: "Agents" },
  agentRow: (agent) => ({ role: "listitem", holding: agent }),
  // Create's card: the template it starts from, what is typed, and what it says in refusal.
  createWindow: { role: "dialog", name: "Create New Agent" },
  createCard: { role: "form", name: "Create" },
  template: { role: "button", name: /^Template: / },
  startFrom: (template) => ({ role: "menuitemradio", holding: template }),
  name: { role: "textbox", name: "Name" },
  purpose: { role: "textbox", name: "What it's for" },
  create: { role: "button", name: "Create" },
  refusal: { role: "alert" },
  // An agent's own page in Team.
  agentName: (agent) => ({ role: "heading", name: agent, level: 1 }),
  state: { role: "status", name: "State" },
  message: { role: "button", name: "Message" },
  setup: { role: "button", name: "Setup" },
  // Your conversation with an agent, opened from its page.
  chats: { role: "complementary", name: "Chats" },
  chatWith: (agent) => ({ role: "heading", name: agent, level: 2 }),
  messages: { role: "region", name: "Messages" },
  messageBox: { role: "textbox", name: "Message" },
  send: { role: "button", name: "Send" },
  closeChats: { role: "button", name: "Close chats" },
  said: (words) => ({ text: words }),
  // An agent's setup, and a unit's form in a window of its own.
  setupWindow: (agent) => ({ role: "dialog", name: `${agent}'s setup` }),
  addUnit: { role: "button", name: "Add a unit" },
  unit: (title) => ({ role: "menuitem", name: title }),
  unitWindow: (agent, title) => ({ role: "dialog", name: `${agent}'s ${title.toLowerCase()}` }),
  fieldLabel: (title) => ({ text: title, first: true }),
  field: (role, title) => ({ role, name: title }),
  choices: { role: "listbox" },
  anyChoice: { role: "option" },
  choice: (title) => ({ role: "option", holding: title }),
  cancel: { role: "button", name: "Cancel" },
  // The control each kind of field is drawn as. A kind that isn't here fails the form's step.
  kinds: {
    text: "textbox",
    directory: "textbox",
    number: "spinbutton",
    toggle: "switch",
    choice: "combobox",
  },
  words: {
    // How a row and an agent's page say a running agent stands.
    running: ["Idle", "Working"],
    // The template with nothing in it, which needs no computer.
    emptyTemplate: "Empty",
  },
};

/** The agent this run makes: a name no first agent has. */
const AGENT = "Scout";
const PURPOSE = "Answers the packed page's check";
/**
 * What is sent to it, and what the stand-in model has it answer: plain words, with nothing in them
 * that JSON writes another way, so a request that holds them is known by them.
 */
const MESSAGE = "Are you there, on the packed page?";
const REPLY = "The packed page heard you.";
/** How long anything on the page is waited for, and a reply, which the agent's turn takes. */
const WAIT = 15_000;
const REPLY_WAIT = 30_000;
/**
 * How long, from the app's start, the core is given to make a fresh home's first agent before the
 * first screen is said to be empty. On a Mac it first gives AgentOrg's Mac app 3 s to answer, and
 * then makes the agent without it; where there is no Mac it makes it at once.
 */
const FIRST_AGENT_WAIT = 8_000;
/** Where OpenAI's sign-in is, which the browser never reaches, and the page's own way back. */
const OPENAI_SIGN_IN = "auth.openai.com";
const CALLBACK = "/oauth/chatgpt";
const TABLE =
  "The names this script looks for are in the PAGE table at the top of scripts/page-packed.mjs.";
const CLEAN =
  "no uncaught error on the page, no failed or refused request for its own files, nothing asked of another machine, and no content-security-policy violation but its own script's try at eval";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const fakeFile = join(root, "packages/agent-provider/chatgpt/dist/test/fake-openai.js");
if (!existsSync(join(root, "packages/app/dist/src/cli.js")) || !existsSync(fakeFile)) {
  console.error("Build first: npm run build");
  process.exit(1);
}

const kept = process.env.PAGE_PACKED_SHOTS ? resolve(process.env.PAGE_PACKED_SHOTS) : undefined;
if (kept) mkdirSync(kept, { recursive: true });
const work = mkdtempSync(join(kept ?? tmpdir(), "agentorg-page."));
// Whatever ends this process, its folder goes with it.
process.on("exit", () => rmSync(work, { recursive: true, force: true }));

/** What must never be printed: the sign-in address and its code, once they are known. */
const secrets = [];
/** `text` with no sign-in address, code or token in it. */
const scrub = (text) =>
  secrets
    .reduce((clean, secret) => clean.replaceAll(secret, "(withheld)"), String(text))
    .replace(/\/signin#\S*/g, "/signin")
    .replace(/([?&](?:code|state|session|token|client_id)=)[^&\s"')]+/g, "$1(withheld)")
    .replace(/Bearer \S+/g, "Bearer (withheld)");
const say = (line) => console.log(scrub(line));
const noted = (line) => say(`noted: ${line}`);
const quoted = (words) => JSON.stringify(words);
const escaped = (words) => words.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const seconds = (ms) => `${(ms / 1000).toFixed(1)} s`;

/** What the run did not meet, in the lines a reader is given. */
class Unmet extends Error {
  constructor(...lines) {
    super(lines[0]);
    this.lines = lines.flatMap((line) => String(line).split("\n"));
  }
}
/** What was expected, and what was there instead. */
const unmet = (expected, showed) =>
  new Unmet(`expected: ${expected}`, ...(showed === undefined ? [] : [showed]));
/** The walk ends here: the step that ended it has said why. */
class Stop extends Error {}
/** For a wait on words that are not the table's own: its failure says where they come from. */
const from = (source) => (error) => {
  if (error instanceof Unmet) error.lines.splice(1, 0, source);
  throw error;
};

/** `promise`, or a failure if it takes longer than `ms`. */
async function within(promise, ms, what) {
  let timer;
  try {
    return await Promise.race([
      promise,
      new Promise((_, late) => {
        timer = setTimeout(() => late(unmet(`${what} within ${seconds(ms)}`)), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/** A command, run to its end: what it printed, or a failure with what it said. */
function run(program, args, { env = process.env, cwd, ms = 120_000 } = {}) {
  return new Promise((done, failed) => {
    execFile(
      program,
      args,
      { env, cwd, timeout: ms, maxBuffer: 64 * 1024 * 1024 },
      (error, stdout, stderr) => {
        if (!error) return done(String(stdout));
        const named = [program === process.execPath ? "node" : program, ...args.slice(0, 3)];
        failed(unmet(`${named.join(" ")} to end well`, String(stderr).trim() || error.message));
      },
    );
  });
}

// ---- The page: what is looked for, how it is waited for, and what the browser sees go wrong.

let app;
let browser;
let context;
let page;
/** The step under way, and the steps that failed. */
let current = "";
const failures = [];
/** The step under way as a failure names it: by its number, when it is one of the seven. */
const stepNow = () => (/^\d/.test(current) ? `step ${current[0]}` : `the step ${quoted(current)}`);
/** Each thing looked for, with its key in PAGE and how a failure describes it. */
const looked = new WeakMap();
const lookedFor = (found) => {
  const { key, words } = looked.get(found) ?? { key: "(no key)", words: String(found) };
  return `PAGE.${key}, ${words}`;
};

/** One thing on the page by its key in PAGE, within `scope`. */
function the(key, scope, ...named) {
  const entry = typeof PAGE[key] === "function" ? PAGE[key](...named) : PAGE[key];
  const { role, name, level, text, holding, first } = entry;
  let found = role
    ? scope.getByRole(role, {
        ...(name === undefined ? {} : { name, exact: true }),
        ...(level === undefined ? {} : { level }),
      })
    : scope.getByText(text, { exact: true });
  if (holding !== undefined)
    found = found.filter({ has: page.getByText(holding, { exact: true }) });
  if (first) found = found.first();
  const called =
    name instanceof RegExp ? ` named like ${name}` : name ? ` named ${quoted(name)}` : "";
  const held = holding === undefined ? "" : ` holding the words ${quoted(holding)}`;
  const words = role
    ? `a ${role}${level ? ` of level ${level}` : ""}${called}${held}`
    : `the words ${quoted(text)}`;
  looked.set(found, { key, words });
  return found;
}
/** Whichever of two is there, named in a failure as the first. */
function either(one, other) {
  const both = one.or(other);
  looked.set(both, looked.get(one));
  return both;
}
/**
 * A name that was waited for in vain, in the three things a reader needs: which name, by its key
 * in PAGE with its role and words; the step that looked for it; and where the names are.
 */
function missing(found, ms, how, error) {
  const several = /strict mode violation/.test(String(error?.message));
  const other = error && error.name !== "TimeoutError" && !several;
  return new Unmet(
    `looked for ${lookedFor(found)}: ${stepNow()} waited ${seconds(ms)} for it, and ${several ? "more than one was there" : how}`,
    ...(other ? [String(error.message).split("\n")[0]] : []),
    TABLE,
  );
}
async function shown(found, ms = WAIT) {
  await found
    .waitFor({ state: "visible", timeout: ms })
    .catch((error) => Promise.reject(missing(found, ms, "it was not there", error)));
  return found;
}
async function gone(found, ms = WAIT) {
  await found
    .waitFor({ state: "hidden", timeout: ms })
    .catch((error) => Promise.reject(missing(found, ms, "it was still there", error)));
}
async function press(found, ms = WAIT) {
  await found
    .click({ timeout: ms })
    .catch((error) => Promise.reject(missing(found, ms, "it could not be pressed", error)));
}
/** What something on the page says, as it is drawn, once it is there. */
async function wordsOf(found, ms = WAIT) {
  return (
    await found
      // biome-ignore lint/performance/useDomNodeTextContent: the words drawn, as a person reads them.
      .innerText({ timeout: ms })
      .catch((error) => Promise.reject(missing(found, ms, "it was not there", error)))
  ).trim();
}
/**
 * Waits until something says what is expected: for a list of words, one of them as a whole part
 * of it; for one string, anywhere in it.
 */
async function says(found, expected, ms = WAIT) {
  const one = Array.isArray(expected)
    ? { has: page.getByText(new RegExp(`^(${expected.map(escaped).join("|")})$`)) }
    : { hasText: expected };
  await shown(found, ms);
  await found
    .filter(one)
    .first()
    .waitFor({ state: "visible", timeout: ms })
    .catch(async () => {
      const wanted = Array.isArray(expected) ? expected.map(quoted).join(" or ") : quoted(expected);
      const said = await wordsOf(found, 1000).catch(() => "(nothing)");
      throw new Unmet(
        `expected: ${lookedFor(found)}, to say ${wanted}: ${stepNow()} waited ${seconds(ms)}`,
        `it said: ${said.replace(/\s+/g, " ")}`,
        TABLE,
      );
    });
}

/** What the browser saw go wrong, each said once, in the step it was first seen in. */
const seen = [];
const told = new Set();
const wrong = (line) => {
  if (!told.has(line)) seen.push(line);
  told.add(line);
};
/**
 * What the browser has seen besides: the core's policy on the page, OpenAI's page asked for, and
 * how often the page's own script tried eval.
 */
const heard = { policy: false, authorized: 0, evals: 0 };
const own = (url) => new URL(url).origin === app.url;
const pathOf = (url) => new URL(url).pathname;
/**
 * The one violation of the core's policy that is noted and not failed: a script of the app's own
 * trying eval. As the page loads, zod tries `new Function` once to see whether it may; the policy
 * refuses it, zod goes on without, and the page works. The page is not this run's to change, so
 * step 2 says it on a `noted:` line, and no load of the page fails a step for it. Nothing else is
 * let through: only the script-src directive, with eval blocked, in one of the app's own files.
 * The browser tells of it by the violation's event alone and writes nothing of it to its console,
 * so the console's refusals all still fail. This can go when the page stops probing, as zod's
 * `jitless` setting makes it: step 2 then notes nothing of it.
 */
const ownScriptTriedEval = (said) =>
  said.directive === "script-src" &&
  said.blocked === "eval" &&
  URL.canParse(said.source ?? "") &&
  own(said.source);
/** A round trip through the page: what it reported before now has arrived. */
const arrived = () => page.evaluate(() => undefined).catch(() => {});
/** What went wrong on the page since it was last asked. */
async function judge() {
  await arrived();
  return seen.splice(0);
}

/**
 * A tab that tells what goes wrong in it, from before the page's first script: an uncaught error,
 * a request for the app's own files that fails or is refused, a content-security-policy violation.
 * Nothing it asks of another machine is let through. OpenAI's authorize address alone is answered,
 * as the person approving there: `fake` sends the browser back to the page's own callback.
 */
async function openTab(fake) {
  context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  context.setDefaultTimeout(WAIT);
  await context.exposeBinding("pagePackedPolicy", (_source, said) => {
    if (ownScriptTriedEval(said)) {
      heard.evals++;
      return;
    }
    const from = URL.canParse(said.source ?? "") ? pathOf(said.source) : said.source;
    const at = from ? `, at ${from} line ${said.line} column ${said.column}` : "";
    wrong(
      `a content-security-policy violation: ${said.directive} blocked ${said.blocked || "something"}${at}`,
    );
  });
  await context.addInitScript(() => {
    document.addEventListener("securitypolicyviolation", (event) =>
      globalThis.pagePackedPolicy?.({
        directive: event.effectiveDirective,
        blocked: event.blockedURI,
        source: event.sourceFile,
        line: event.lineNumber,
        column: event.columnNumber,
      }),
    );
  });
  context.on("weberror", (error) =>
    wrong(`an uncaught error on the page: ${error.error().message}`),
  );
  context.on("console", (message) => {
    if (message.type() === "error" && /content security policy/i.test(message.text()))
      wrong(`the browser's console: ${message.text().slice(0, 300)}`);
  });
  context.on("requestfailed", (request) => {
    if (own(request.url()))
      wrong(`a request for ${pathOf(request.url())} failed: ${request.failure()?.errorText}`);
  });
  context.on("response", (response) => {
    if (!own(response.url())) return;
    const at = pathOf(response.url());
    if (at === "/" && response.headers()["content-security-policy"]) heard.policy = true;
    // The page's own way back from ChatGPT sends the browser on, by design.
    if (!response.ok() && !(at === CALLBACK && response.status() === 303))
      wrong(`${at} was answered ${response.status()}`);
  });
  await context.route(
    (url) => /^https?:$/.test(url.protocol) && url.origin !== app.url,
    async (route) => {
      const url = new URL(route.request().url());
      if (url.host === OPENAI_SIGN_IN)
        try {
          const location = await fake.authorize(url.href);
          heard.authorized++;
          return await route.fulfill({ status: 302, headers: { location } });
        } catch (error) {
          wrong(`the stand-in for OpenAI did not take ${url.pathname}: ${error.message}`);
        }
      else wrong(`the page asked another machine for something: ${url.origin}${url.pathname}`);
      await route.abort();
    },
  );
  page = await context.newPage();
}

/** A step: its name, what it does, and what the browser saw go wrong meanwhile. */
async function step(title, walk, { judged = true } = {}) {
  current = title;
  say(`== ${title}`);
  try {
    await walk();
  } catch (error) {
    await fail(title, error);
    throw new Stop();
  }
  const bad = judged && page ? await judge() : [];
  if (bad.length > 0) await fail(title, new Unmet(`expected: ${CLEAN}`, ...bad), false);
}
/** Says a step failed: what was expected, and what the page showed, in words. */
async function fail(title, error, drawn = true) {
  failures.push(title);
  say(`FAILED ${title}`);
  const lines = error instanceof Unmet ? error.lines : String(error?.stack ?? error).split("\n");
  for (const line of lines) say(`  ${line}`);
  if (!page || page.isClosed() || !drawn) return;
  const words = await page
    .locator("body")
    .ariaSnapshot({ timeout: 5000 })
    .catch(() => "(the page could not be read)");
  const all = words.split("\n");
  say("  the page showed:");
  for (const line of all.slice(0, 80)) say(`    ${line}`);
  if (all.length > 80) say(`    (${all.length - 80} more lines)`);
  if (!kept) return;
  const picture = join(kept, `page-packed-step-${/^\d/.test(title) ? title[0] : "start"}.png`);
  await page.screenshot({ path: picture, timeout: 5000 }).then(
    () => say(`  a picture of the page is in ${picture}`),
    () => {},
  );
}

/**
 * How ChatGPT's requests leave: each is answered in this process by the agent provider's tests'
 * fake of OpenAI, and none goes to the network. A request for a model's answer is answered with
 * nothing, whichever agent asks, but the one that holds the message this run sent: that one is
 * answered as an agent answers a person, by a call of `send` with the reply, once. Such requests
 * are given their answer and handed to the fake one at a time, so another agent's request can't
 * take the reply meant for ours.
 */
function standInModel(fake, completed) {
  let waiting;
  let line = Promise.resolve();
  const answerTo = (body) => {
    const input = Array.isArray(body.input) ? body.input : [];
    const offered = Array.isArray(body.tools) && body.tools.some((tool) => tool.name === "send");
    const ours =
      waiting &&
      input.findLast(
        (one) => one?.role === "user" && JSON.stringify(one.content ?? "").includes(waiting.hears),
      );
    // Once the reply is among what was said, the turn is answered with nothing, and ends.
    if (!offered || !ours || JSON.stringify(input).includes(waiting.says)) return [];
    // The agent is shown each message under a number, which its answer names.
    const number = Number(/\[(\d+)\]/.exec(JSON.stringify(ours.content))?.[1] ?? 1);
    return [
      {
        type: "function_call",
        call_id: "page-packed",
        name: "send",
        arguments: JSON.stringify({ message: number, text: waiting.says }),
      },
    ];
  };
  return {
    /** From now on, the message that holds `hears` is answered with `says`. */
    answer(hears, says) {
      waiting = { hears, says };
    },
    fetch(request) {
      if (!new URL(request.url).pathname.endsWith("/responses")) return fake.handle(request);
      const answered = line.then(async () => {
        const body = await request
          .clone()
          .json()
          .catch(() => ({}));
        fake.script({ events: [completed(answerTo(body))] });
        return fake.handle(request);
      });
      line = answered.catch(() => {});
      return answered;
    },
  };
}

// The web unit checks its MCP server on creation. Offer discovery only, with no tools to run.
const web = createServer(async (request, response) => {
  if (request.method !== "POST" || request.url !== "/mcp") return response.writeHead(405).end();
  try {
    const parts = [];
    for await (const part of request) parts.push(part);
    const { id, method, params } = JSON.parse(Buffer.concat(parts).toString("utf8"));
    if (method === "notifications/initialized") return response.writeHead(202).end();
    let result;
    if (method === "initialize")
      result = {
        protocolVersion: params.protocolVersion,
        capabilities: { tools: {} },
        serverInfo: { name: "page-packed", version: "1.0.0" },
      };
    else if (method === "tools/list") result = { tools: [] };
    else return response.writeHead(400).end();
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({ jsonrpc: "2.0", id, result }));
  } catch {
    response.writeHead(400).end();
  }
});

// ---- The run.

let ending;
/** Close the browser and the app before the web unit's server. */
const end = () => {
  ending ??= (async () => {
    const stuck = [];
    if (browser)
      await within(browser.close(), 30_000, "the browser to close").catch((error) =>
        stuck.push(`closing the browser: ${error.message}`),
      );
    if (app)
      await within(app.close(), 60_000, "the app to close").catch((error) =>
        stuck.push(`closing the app: ${error.message}`),
      );
    if (web.listening) await new Promise((done) => web.close(done));
    return stuck;
  })();
  return ending;
};
for (const [signal, code] of [
  ["SIGINT", 130],
  ["SIGTERM", 143],
])
  process.once(signal, () => void end().finally(() => process.exit(code)));
for (const event of ["uncaughtException", "unhandledRejection"])
  process.once(event, (error) => {
    console.error(scrub(String(error?.stack ?? error)));
    void end().finally(() => process.exit(1));
  });

// An account folder of the run's own, so nothing of this machine's is looked at: no AgentOrg Mac,
// no AgentComputer service's record, no home the environment names.
const account = join(work, "account");
const install = join(work, "install");
const home = join(work, "home");
const agentorg = join(install, "node_modules/.bin/agentorg");
/** The PATH `agentorg` runs with: this Node first. */
const ownPath = [dirname(process.execPath), ...(process.env.PATH ?? "").split(delimiter)]
  .filter((folder, at, all) => folder && all.indexOf(folder) === at)
  .join(delimiter);
/** One of the person's calls, made by the installed `agentorg` through the running app. */
const person = async (slot, method, input) =>
  JSON.parse(
    await run(
      agentorg,
      ["call", slot, method, ...(input ? [JSON.stringify(input)] : []), "--home", home],
      { env: { ...process.env, PATH: ownPath }, ms: 60_000 },
    ),
  );

const times = [];
const clock = (part, since) => times.push(`${part} ${seconds(Date.now() - since)}`);
const began = Date.now();
try {
  let tarball = "";
  let mark = Date.now();
  await step("pack the cli", async () => {
    const printed = await run(process.execPath, [
      join(root, "packages/app/scripts/pack.js"),
      join(work, "packs"),
    ]);
    tarball = printed.trim().split("\n").at(-1);
    say(tarball.slice(dirname(tarball).length + 1));
  });
  clock("pack", mark);

  mark = Date.now();
  let version = "";
  await step("install the one tarball into an empty folder", async () => {
    mkdirSync(install);
    writeFileSync(join(install, "package.json"), '{"private":true}\n');
    await run("npm", ["install", "--silent", "--no-audit", "--no-fund", tarball], {
      cwd: install,
      ms: 300_000,
    });
    version = JSON.parse(
      readFileSync(join(install, "node_modules/@agentorg/cli/package.json"), "utf8"),
    ).version;
    say(`@agentorg/cli ${version}`);
  });
  clock("install", mark);

  mark = Date.now();
  await step("start the headless shell, then take an account folder of the run's own", async () => {
    mkdirSync(account);
    // Started first, while Playwright still finds the browsers it installed under the real one.
    browser = await chromium.launch({ env: { ...process.env, HOME: account } });
    process.env.HOME = account;
    for (const name of ["AGENTCOMPUTER_DATA", "XDG_DATA_HOME", "AGENTORG_HUB_HOME"])
      delete process.env[name];
    // The app looks for `agentcomputer` on its PATH to start a service with: it finds none here.
    process.env.PATH = ownPath
      .split(delimiter)
      .filter((folder) => !existsSync(join(folder, "agentcomputer")))
      .join(delimiter);
  });

  let fake;
  let started = 0;
  let model;
  let ran;
  await step("start the installed app on a fresh home, its model a stand-in", async () => {
    const { fakeOpenAI, completed } = await import(pathToFileURL(fakeFile).href);
    fake = await fakeOpenAI();
    model = standInModel(fake, completed);
    web.listen(0, "127.0.0.1");
    await once(web, "listening");
    const webUrl = `http://127.0.0.1:${web.address().port}/mcp`;
    // The installed package's own export, found from the folder it was installed into.
    const installed = createRequire(join(install, "package.json")).resolve("@agentorg/cli");
    const { startApp } = await import(pathToFileURL(installed).href);
    // As cli.js starts it, and with how ChatGPT's requests leave.
    app = await within(
      startApp({
        home,
        port: 0,
        firstRun: { assistant: true, fetch: model.fetch, computer: { webUrl } },
      }),
      60_000,
      "the app to start",
    );
    started = Date.now();
    if (!app.frontend?.startsWith(realpathSync(install) + sep))
      throw unmet("the app to serve the frontend the installed cli carries", app.frontend);
    ran = await within(app.firstRun, 60_000, "the first run to end");
    for (const program of ["chatgpt", "placement", "executor", "mcp", "computer", "management"])
      if (!ran?.[program]) throw unmet(`the first run to start ${program}`, "it did not");
    say("it serves the frontend it carries; ChatGPT, the providers and management started");
  });

  let address = "";
  await step("agentorg open hands the sign-in address to the browser opener", async () => {
    // The stand-in for `open` and `xdg-open`: it keeps what it is given, and opens nothing.
    const bin = join(work, "opener");
    mkdirSync(bin);
    const opener = join(bin, process.platform === "darwin" ? "open" : "xdg-open");
    const given = join(work, "address");
    writeFileSync(
      opener,
      [
        "#!/bin/sh",
        "umask 077",
        'printf \'%s\' "$1" >"$PAGE_PACKED_ADDRESS.part" &&',
        '  mv "$PAGE_PACKED_ADDRESS.part" "$PAGE_PACKED_ADDRESS"',
        "",
      ].join("\n"),
    );
    chmodSync(opener, 0o755);
    await run(agentorg, ["open", "--home", home], {
      env: { ...process.env, PATH: `${bin}${delimiter}${ownPath}`, PAGE_PACKED_ADDRESS: given },
      ms: 60_000,
    });
    // The opener is started and left: its file is there a moment after the command ends.
    const until = Date.now() + WAIT;
    while (!existsSync(given)) {
      if (Date.now() > until) throw unmet("the opener to be given an address", "it was not");
      await new Promise((again) => setTimeout(again, 50));
    }
    if ((statSync(given).mode & 0o777) !== 0o600)
      throw unmet("the address kept in a file only its owner reads", "others can read it");
    address = readFileSync(given, "utf8");
    rmSync(given);
    secrets.push(address, address.slice(address.indexOf("#") + 1));
    if (!address.startsWith(`${app.url}/signin#`) || address.length < app.url.length + 24)
      throw unmet("this app's sign-in address, with a code", "something else");
    say("a sign-in address of this app's, kept unprinted");
  });
  clock("start", mark);

  mark = Date.now();
  let firstScreen = "";
  await step(
    "1. the browser at the sign-in address ends signed in, with the page's frame drawn",
    async () => {
      await openTab(fake);
      await page.goto(address, { timeout: WAIT }).catch((error) => {
        throw unmet("the sign-in address to open", error.message.split("\n")[0]);
      });
      const frame = the("frame", page);
      await shown(either(frame, the("signedOut", page)));
      if (!(await frame.isVisible()))
        throw unmet("the page's frame, signed in", "the signed-out screen");
      await page.waitForLoadState("load", { timeout: WAIT });
      // Which first screen this is, a note either way. The core is first given its time to make
      // the home's first agent, so the walk doesn't race it: once the person has made an agent,
      // the core makes none. Then the page, which loaded before that agent was there, is given
      // the time to show its conversation, with no reload. Both moments are noted, from the app's
      // start, as the walk met them: the core's list read with the agent in it, then that wait over.
      try {
        let made;
        let took;
        do {
          if (made) await new Promise((again) => setTimeout(again, 200));
          made = (await person("agents", "list")).agents.map((agent) => agent.name);
          took = Date.now() - started;
        } while (made.length === 0 && took < FIRST_AGENT_WAIT);
        const open =
          made.length > 0 &&
          (await the("aConversation", page)
            .waitFor({ state: "visible", timeout: WAIT })
            .then(
              () => true,
              () => false,
            ));
        const showed = Date.now() - started;
        let first;
        for (const name of open ? made : [])
          if (await the("conversationWith", page, name).isVisible()) first ??= name;
        noted(
          made.length === 0
            ? `the first screen is empty: no agent was made within ${seconds(FIRST_AGENT_WAIT)}`
            : first
              ? `the first screen shows a first agent: ${first}, made ${seconds(took)} after the app started and shown on the page at ${seconds(showed)}`
              : `the first screen shows no agent, though one was made: ${made.join(", ")}`,
        );
      } catch (error) {
        noted(`which first screen this is could not be told: ${error.message.split("\n")[0]}`);
      }
      firstScreen = `${await wordsOf(frame)}\n${await wordsOf(the("place", page))}`;
    },
    // What the browser saw while the page loaded is step 2's to say.
    { judged: false },
  );

  await step("2. the packed page loads clean under the real core's headers", async () => {
    if (!heard.policy)
      throw unmet("the page to come with the core's content-security-policy", "it had none");
    // Its own script's try at eval is noted, with how often it was seen while the page loaded:
    // see `ownScriptTriedEval`. A page that no longer tries has nothing said of it.
    await arrived();
    const often = heard.evals === 1 ? "once" : heard.evals === 2 ? "twice" : `${heard.evals} times`;
    if (heard.evals > 0)
      noted(
        `the page's own script tried eval ${often} as it loaded, and the core's policy refused it: zod probes for whether it may, and the page works without (zod's jitless setting would skip the probe)`,
      );
  });

  await step("3. Sign in with ChatGPT on the page completes against the stand-in", async () => {
    const banner = await shown(the("setUp", page));
    // The page goes to ChatGPT in its own tab; whichever tab comes back is heard here.
    const back = context
      .waitForEvent("response", {
        predicate: (response) => own(response.url()) && pathOf(response.url()) === CALLBACK,
        timeout: WAIT,
      })
      .catch(() => undefined);
    await press(the("continueWithChatGPT", banner));
    const answered = await back;
    if (heard.authorized !== 1)
      throw unmet(
        "the press to lead once to OpenAI's authorize address",
        `the browser asked for it ${heard.authorized} times`,
      );
    if (!answered)
      throw unmet(`the browser to come back to the page's own ${CALLBACK}`, "it did not");
    const on = await answered.headerValue("location");
    if (on !== "/")
      throw unmet("the callback to finish the sign-in and send the browser to the page", on);
    // Back on the page, nothing is left to set up, and Account says who is signed in.
    const frame = await shown(the("frame", page));
    await gone(the("setUp", page));
    await press(the("settings", frame));
    const settings = await shown(the("settingsWindow", page));
    await press(the("account", the("sections", settings)));
    await says(the("chatGPTAccount", settings), fake.options.email);
    // Whether the page shows a version anywhere a person would look: a note, whatever it finds.
    try {
      const where = firstScreen.includes(version) ? ["the first screen"] : [];
      for (const section of await the("section", the("sections", settings)).all()) {
        const name = await wordsOf(section);
        await section.click();
        await the("sectionShown", settings, name)
          .waitFor({ state: "visible", timeout: 5000 })
          .catch(() => {});
        if ((await wordsOf(settings)).includes(version)) where.push(`Settings' ${name}`);
      }
      noted(
        where.length > 0
          ? `the page shows its version, ${version}, in ${where.join(" and ")}`
          : `the page shows no version: ${version} is not on the first screen or in any section of Settings`,
      );
    } catch (error) {
      noted(`whether the page shows a version could not be told: ${error.message.split("\n")[0]}`);
    }
    await press(the("close", settings));
    await gone(settings);
  });

  await step(
    "4. Create makes an agent from a typed name and purpose, shown in Team as running",
    async () => {
      await press(the("team", the("frame", page)));
      const team = await shown(the("teamList", page));
      await press(the("newAgent", team));
      const window_ = await shown(the("createWindow", page));
      const card = the("createCard", window_);
      const create = await shown(the("create", card));
      await press(the("name", card));
      await page.keyboard.type(AGENT);
      await press(the("purpose", card));
      await page.keyboard.type(PURPOSE);
      // What Create does: it says why not on its card, or its window closes on the agent made.
      // Neither is expected: whichever comes is taken, and it is given `WAIT` to come.
      let pressedAt = 0;
      const pressed = async () => {
        await press(create);
        pressedAt = Date.now();
        const refusal = the("refusal", card);
        const came = await Promise.race([
          refusal.waitFor({ state: "visible", timeout: WAIT }).then(
            () => "refused",
            () => undefined,
          ),
          window_.waitFor({ state: "hidden", timeout: WAIT }).then(
            () => "made",
            () => undefined,
          ),
        ]);
        if (came === "made") return undefined;
        if (came === "refused") return (await wordsOf(refusal)).replace(/\s+/g, " ");
        throw unmet(
          `Create to make ${AGENT}, or to say why not, within ${seconds(WAIT)}`,
          "it did neither",
        );
      };
      // From the template the card opens on. Refused, as it is today for a template with a
      // computer where there is none, the agent is made from the empty one instead.
      const asked = await wordsOf(the("template", card));
      const empty = PAGE.words.emptyTemplate;
      let from = asked;
      let said = await pressed();
      const refused = said;
      if (said !== undefined && asked !== empty) {
        await press(the("template", card));
        await press(the("startFrom", page, empty));
        await says(the("template", card), [empty]);
        from = empty;
        said = await pressed();
      }
      if (said !== undefined)
        throw unmet(`Create to make ${AGENT} from the ${from} template`, `it said: ${said}`);
      // In Team under its own name, wherever its row is, and running: its row and its page say
      // so in the page's words, and the core lists it as running.
      const row = await shown(the("agentRow", the("agents", team), AGENT));
      const rowTook = Date.now() - pressedAt;
      await press(row);
      await shown(the("agentName", the("place", page), AGENT));
      await says(the("state", the("place", page)), PAGE.words.running);
      await says(row, PAGE.words.running);
      const mine = (await person("agents", "list")).agents.filter((one) => one.name === AGENT);
      if (mine.length !== 1 || mine[0].status?.state !== "running")
        throw unmet(
          `the core to list one agent named ${AGENT}, running`,
          `it lists: ${JSON.stringify(mine.map((one) => one.status))}`,
        );
      // The note says the template it was made from and what the card said; made at once, also
      // what its computer is, as the core says; and how long after the press of Create that made
      // it, the last one, its row was shown in Team.
      let computer = "";
      if (refused === undefined) {
        const { units } = await person("agents", "get", { agent: mine[0].agent }).catch(() => ({}));
        const one = units?.find((unit) => unit.unit === "computer");
        computer = `; its computer: ${one ? JSON.stringify(one.values ?? {}) : units ? "none" : "not read"}`;
      }
      const inTeam = `its row was in Team ${seconds(rowTook)} after Create was pressed`;
      noted(
        refused === undefined
          ? `${AGENT} was made from the ${from} template: Create said nothing${computer}; ${inTeam}`
          : `${AGENT} was made from the ${from} template: asked for from ${asked}, the Create card said: ${refused}; ${inTeam} again`,
      );
    },
  );

  await step(
    "5. a message typed and sent to that agent is answered, the reply drawn in its conversation",
    async () => {
      // Its conversation, opened from its own page: the one headed by its name.
      await press(the("agentRow", the("agents", the("teamList", page)), AGENT));
      await shown(the("agentName", the("place", page), AGENT));
      await press(the("message", the("place", page)));
      const chats = await shown(the("chats", page));
      await shown(the("chatWith", chats, AGENT));
      await press(the("messageBox", chats));
      await page.keyboard.type(MESSAGE);
      // Scripted just before it is sent, for the request that holds this message alone.
      model.answer(MESSAGE, REPLY);
      await press(the("send", chats));
      // What was said is drawn among its messages, and then the reply. Where each is drawn is the
      // page's own to choose.
      const said = the("messages", chats);
      await shown(the("said", said, MESSAGE));
      await shown(the("said", said, REPLY), REPLY_WAIT).catch(
        from("these are the words the stand-in model has the agent send in reply"),
      );
      await press(the("closeChats", chats));
      await gone(chats);
    },
  );

  await step("6. the computer's form is drawn as AgentComputer's connector gives it", async () => {
    // The form as the connector gives it now: the person's own call, by the installed `agentorg`.
    const { units } = await person("agents", "units");
    const unit = units.find((one) => one.provider === ran.computer && one.id === "computer");
    if (!unit?.form?.length)
      throw unmet("the computer connector to offer a computer with a form", "it offers none");
    // Where a computer is set up for an agent: its own setup, the agent found by its name.
    await press(the("agentRow", the("agents", the("teamList", page)), AGENT));
    await shown(the("agentName", the("place", page), AGENT));
    await press(the("setup", the("place", page)));
    const setup = await shown(the("setupWindow", page, AGENT));
    await press(the("addUnit", setup));
    const gives = `the connector gives ${quoted(unit.title)}`;
    await press(the("unit", page, unit.title)).catch(from(`${gives} as the unit's title`));
    const form = await shown(the("unitWindow", page, AGENT, unit.title));
    for (const field of unit.form) {
      const kind = PAGE.kinds[field.type];
      if (!kind)
        throw new Unmet(
          `expected: the field ${quoted(field.title)} drawn as its kind, ${field.type}`,
          "PAGE.kinds names no control for that kind",
          TABLE,
        );
      if (field.visible)
        throw unmet(
          `the field ${quoted(field.title)} looked at`,
          `it is shown only once ${quoted(field.visible.field)} is answered a certain way, which this check does not do yet`,
        );
      const asks = `${gives} a field ${quoted(field.title)} of the kind ${field.type}`;
      await shown(the("fieldLabel", form, field.title)).catch(from(`${asks}: its label`));
      const control = await shown(the("field", form, kind, field.title)).catch(
        from(`${asks}, which PAGE.kinds says is drawn as a ${kind}`),
      );
      if (field.type !== "choice") continue;
      // Each choice of a choice field is offered, and nothing else is.
      const choices = field.options ?? [];
      await press(control);
      const offered = await shown(the("choices", page));
      for (const option of choices)
        await shown(the("choice", offered, option.title)).catch(
          from(`${asks}, with the choice ${quoted(option.title)}`),
        );
      const drawn = await the("anyChoice", offered).count();
      if (drawn !== choices.length)
        throw unmet(
          `${quoted(field.title)} to offer its ${choices.length} choices and no more`,
          `it offers ${drawn}`,
        );
      await page.keyboard.press("Escape");
      await gone(offered);
    }
    const fields = unit.form.map(
      (field) =>
        `${field.title} (${field.type}${field.options ? `, ${field.options.length} choices` : ""})`,
    );
    say(`${unit.title}: ${fields.join("; ")}`);
    await press(the("cancel", form));
    await gone(form);
    await press(the("close", setup));
    await gone(setup);
  });
  clock("browser", mark);
} catch (error) {
  // A step that ended the walk has said why; anything else is this script's own trouble.
  if (!(error instanceof Stop)) await fail(current || "the run", error);
} finally {
  const mark = Date.now();
  current = "7. a clean end: the app closed, the browser closed, the work folder gone";
  say(`== ${current}`);
  const left = await end();
  if (browser?.isConnected()) left.push("the browser is still connected");
  const answers =
    app &&
    (await fetch(app.url, { signal: AbortSignal.timeout(2000) }).then(
      () => true,
      () => false,
    ));
  if (answers) left.push("the app still answers at its address");
  // Nothing this run started is still running under it.
  const listed = spawnSync("ps", ["-A", "-o", "pid=,ppid=,args="], { encoding: "utf8" });
  const rows = String(listed.stdout)
    .split("\n")
    .map((row) => /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(row))
    .filter(Boolean)
    .map(([, pid, parent, args]) => ({ pid, parent, args }));
  const under = new Set([String(process.pid)]);
  for (let more = true; more; ) {
    more = false;
    for (const row of rows)
      if (under.has(row.parent) && !under.has(row.pid)) more = Boolean(under.add(row.pid));
  }
  for (const row of rows)
    if (under.has(row.pid) && row.pid !== String(process.pid) && row.pid !== String(listed.pid))
      left.push(`still running: ${row.args.slice(0, 120)}`);
  rmSync(work, { recursive: true, force: true });
  if (existsSync(work)) left.push("the work folder is still there");
  if (left.length > 0) {
    failures.push(current);
    say(`FAILED ${current}`);
    for (const line of left) say(`  ${line}`);
  }
  clock("end", mark);
  say(`times: ${times.join(", ")}; all ${seconds(Date.now() - began)}`);
}
if (failures.length > 0) {
  say(`page-packed: ${failures.length} failed`);
  for (const title of failures) say(`  ${title}`);
  process.exitCode = 1;
} else say("page-packed: passed");
// The app and the browser are closed, so nothing holds this process: if something still does, the
// run says so instead of waiting on it.
setTimeout(() => {
  say("FAILED the process did not end by itself: something the run started is still open");
  process.exit(1);
}, 10_000).unref();
