import assert from "node:assert/strict";
import { type ChildProcess, execFile, spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { defineInterface, describeInterface, method } from "@agentorg/sdk";
import { connect, openChannel } from "@agentorg/sdk/client";
import { WebSocketServer } from "ws";
import { z } from "zod";
import { serveSocket } from "../src/index.ts";

// dist/test/hub-cli.test.js → the app's built command.
const cli = join(dirname(fileURLToPath(import.meta.url)), "..", "src", "cli.js");
const notes = defineInterface({
  name: "notes",
  major: 1,
  kind: "rpc",
  methods: {
    write: method({ input: z.object({ text: z.string() }), output: z.object({ n: z.number() }) }),
  },
});
const later = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Run the CLI to its end: its exit code, stdout and stderr. */
const run = (...args: string[]) =>
  new Promise<{ code: number; out: string; err: string }>((resolve) => {
    execFile(process.execPath, [cli, ...args], (error, out, err) =>
      resolve({ code: error ? Number(error.code ?? 1) : 0, out, err }),
    );
  });

/** `agentorg hub` in a fresh home, until its url file shows it listening; stopped with the test. */
async function startHub(t: test.TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "agentorg-cli-"));
  const home = join(dir, "home");
  const hub: ChildProcess = spawn(process.execPath, [cli, "hub", "--home", home], {
    stdio: ["ignore", "ignore", "pipe"],
  });
  let stderr = "";
  hub.stderr?.on("data", (chunk) => {
    stderr += String(chunk);
  });
  t.after(async () => {
    // Still running: neither exited nor killed by a signal (a SIGKILL leaves exitCode null).
    if (hub.exitCode === null && hub.signalCode === null) {
      hub.kill("SIGTERM");
      await new Promise((resolve) => hub.once("exit", resolve));
    }
    rmSync(dir, { recursive: true, force: true });
  });
  for (let waited = 0; !existsSync(join(home, "url")); waited += 20) {
    if (waited > 10_000 || hub.exitCode !== null)
      throw new Error(`the Hub didn't start: ${stderr}`);
    await later(20);
  }
  const url = readFileSync(join(home, "url"), "utf8").trim();
  const credential = readFileSync(join(home, "person-credential"), "utf8").trim();
  return { home, hub, url, credential };
}

test("the person's commands map one to one onto the hub's methods", async (t) => {
  const { home, url } = await startHub(t);
  const actors = await run("actors", "--home", home);
  assert.equal(actors.code, 0, actors.err);
  assert.deepEqual(
    (JSON.parse(actors.out) as { actors: { actorId: string }[] }).actors.map((a) => a.actorId),
    ["hub", "person"],
  );

  // Two external Actors made by `call`, connected with a slot and an export, then bound by `bind`.
  const make = async (name: string) => {
    const made = await run("call", "actors", "create", JSON.stringify({ name }), "--home", home);
    assert.equal(made.code, 0, made.err);
    return JSON.parse(made.out) as { actorId: string; credential: string };
  };
  const p = await make("provider");
  const c = await make("consumer");
  const provider = await connect({
    hubUrl: url,
    ...p,
    exports: { notes },
    start: (ctx) => ctx.exports.notes.implement({ write: async () => ({ n: 1 }) }),
  });
  const consumer = await connect({ hubUrl: url, ...c, slots: { notes } });
  t.after(() => {
    provider.close();
    consumer.close();
  });
  const bound = await run("bind", `${c.actorId}.notes`, `${p.actorId}.notes`, "--home", home);
  assert.equal(bound.code, 0, bound.err);
  assert.deepEqual(JSON.parse(bound.out), { bound: true });
  for (const list of ["bindings", "exports", "audit"]) {
    const listed = await run(list, "--home", home);
    assert.equal(listed.code, 0, `${list}: ${listed.err}`);
    assert.ok(JSON.parse(listed.out), list);
  }
  const audit = JSON.parse((await run("audit", "--home", home)).out) as {
    entries: { kind: string }[];
  };
  assert.ok(audit.entries.some((e) => e.kind === "bind"));
});

test("refusals exit 1 with the reason, and usage mistakes exit 2", async (t) => {
  const { home } = await startHub(t);
  const refused = await run("bind", "person.nope", "hub.grants", "--home", home);
  assert.equal(refused.code, 1);
  assert.match(refused.err, /^Refused \(unknown\): /);
  assert.equal((await run("call", "nope", "list", "{}", "--home", home)).code, 1);

  for (const args of [
    ["frob"],
    ["bind", "person"],
    ["call", "actors"],
    ["call", "actors", "list", "{"],
    ["add"],
  ]) {
    const result = await run(...args, "--home", home);
    assert.equal(result.code, 2, `${JSON.stringify(args)}: ${result.err}`);
    assert.match(result.err, /Usage: agentorg/);
  }
  const elsewhere = mkdtempSync(join(tmpdir(), "agentorg-nohub-"));
  t.after(() => rmSync(elsewhere, { recursive: true, force: true }));
  const nowhere = await run("actors", "--home", elsewhere);
  assert.equal(nowhere.code, 1);
  assert.match(nowhere.err, /Is a Hub running there/);
});

test("the CLI never takes over a channel the person already has, and says so", async (t) => {
  const { home, url, credential, hub } = await startHub(t);
  const held = await openChannel({ hubUrl: url, actorId: "person", credential });
  const blocked = await run("actors", "--home", home);
  assert.equal(blocked.code, 1);
  assert.match(blocked.err, /Something else holds the person's channel/);
  // The holder kept its channel.
  assert.ok(await held.call("actors", "list", {}));
  held.close();
  await held.closed;
  // Once the Hub has seen it go (a moment later), the CLI gets the channel.
  let after = await run("actors", "--home", home);
  for (let tries = 0; after.code !== 0 && tries < 20; tries++)
    after = await run("actors", "--home", home);
  assert.equal(after.code, 0, after.err);

  // A stopped Hub takes its address with it.
  hub.kill("SIGTERM");
  await new Promise((resolve) => hub.once("exit", resolve));
  assert.equal(hub.exitCode, 0);
  assert.equal(existsSync(join(home, "url")), false);
  const stopped = await run("actors", "--home", home);
  assert.equal(stopped.code, 1);
});

test("one Hub per home; commands run at once all succeed; a stale address is NotConnected", async (t) => {
  const { home, hub } = await startHub(t);
  const second = await run("hub", "--home", home);
  assert.equal(second.code, 1);
  assert.match(second.err, /Another Hub has .* open \(process \d+\)/);
  assert.ok(existsSync(join(home, "url")), "the running Hub's address stays");

  const together = await Promise.all(
    Array.from({ length: 4 }, () => run("actors", "--home", home)),
  );
  assert.deepEqual(
    together.map((r) => r.code),
    [0, 0, 0, 0],
    together.map((r) => r.err).join(""),
  );

  // Killed outright, the Hub leaves its address and lock behind: commands say NotConnected, and
  // the next Hub takes the home over.
  hub.kill("SIGKILL");
  await new Promise((resolve) => hub.once("exit", resolve));
  const stale = await run("actors", "--home", home);
  assert.equal(stale.code, 1);
  assert.match(stale.err, /^NotConnected: /);
  const next = spawn(process.execPath, [cli, "hub", "--home", home], { stdio: "ignore" });
  t.after(async () => {
    if (next.exitCode !== null || next.signalCode !== null) return;
    next.kill("SIGTERM");
    await new Promise((resolve) => next.once("exit", resolve));
  });
  let again = await run("actors", "--home", home);
  for (let tries = 0; again.code !== 0 && tries < 50; tries++) {
    await later(50);
    again = await run("actors", "--home", home);
  }
  assert.equal(again.code, 0, again.err);
  assert.equal((await run("--help")).code, 0);
  assert.equal((await run("hub", "--port", "", "--home", home)).code, 2);
});

// ── A call the Hub refuses as at another version ─────────────────────────────────────────────────

/** notes@1 as its provider declared it at an older version: the same interface, another schema. */
const notesBefore = defineInterface({
  name: "notes",
  major: 1,
  kind: "rpc",
  methods: {
    write: method({
      input: z.object({ text: z.string().max(1000) }),
      output: z.object({ n: z.number() }),
    }),
  },
});
/** The person's call on notes, as these tests make it. */
const writeNotes = ["call", "notes", "write", '{"text":"hi"}'];
/** Where the person's call goes: over its own channel to the Hub, or through the app. */
const ways = ["the person's channel", "the app"] as const;

/**
 * A Hub where the person's notes is bound to Management's notes, the person at this version and
 * Management, gone, at the older one: as the app has it on a home an older version made, until
 * management joins. A watcher reads the Hub's audit and Actors, since a command takes the person's
 * channel.
 */
async function atAnotherVersion(t: test.TestContext) {
  const { home, url, credential } = await startHub(t);
  const declaring = (iface: typeof notes) =>
    openChannel({
      hubUrl: url,
      actorId: "person",
      credential,
      declares: { slots: { notes: describeInterface(iface) }, exports: {} },
    });
  let person = await declaring(notesBefore);
  const made = (name: string, bindings?: { slot: string; provider: string; export: string }[]) =>
    person.call("actors", "create", { name, ...(bindings ? { bindings } : {}) }) as Promise<{
      actorId: string;
      credential: string;
    }>;
  const management = await made("Management");
  const watcher = await made("Watcher", [
    { slot: "audit", provider: "hub", export: "audit" },
    { slot: "actors", provider: "hub", export: "actors" },
  ]);
  const watching = await openChannel({ hubUrl: url, ...watcher });
  t.after(() => watching.close());
  /** Management joins, declaring notes as `iface` does; it answers with the text's length. */
  const joins = async (iface: typeof notes) => {
    const joined = await connect({
      hubUrl: url,
      ...management,
      exports: { notes: iface },
      start: (ctx) =>
        ctx.exports.notes.implement({ write: async ({ text }) => ({ n: text.length }) }),
    });
    t.after(() => joined.close());
    return joined;
  };
  const connected = async (actorId: string) =>
    ((await watching.call("actors", "get", { actorId })) as { connected: boolean }).connected;
  const until = async (what: string, check: () => Promise<boolean>) => {
    for (const end = Date.now() + 10_000; !(await check()); await later(50))
      if (Date.now() > end) throw new Error(`Not after ten seconds: ${what}.`);
  };
  /** Management joins at the older version and leaves, gone once the Hub has seen it go. */
  const leftOlder = async () => {
    (await joins(notesBefore)).close();
    await until("Management gone", async () => !(await connected(management.actorId)));
  };
  await leftOlder();
  await person.call("grants", "bind", {
    consumer: "person",
    slot: "notes",
    provider: management.actorId,
    export: "notes",
  });
  person.close();
  // The person at this version: the binding's two ends differ now.
  person = await declaring(notes);
  person.close();
  await until("the person gone", async () => !(await connected("person")));

  /** Each outcome of the person's calls on notes so far, as the audit has them. */
  const outcomes: string[] = [];
  let since = 0;
  const asked = async () => {
    for (let full = true; full; ) {
      const { entries, next } = (await watching.call("audit", "list", { since, limit: 1000 })) as {
        entries: { actor: string; kind: string; details: { slot?: string; outcome?: string } }[];
        next: number;
      };
      for (const { actor, kind, details } of entries)
        if (kind === "call" && actor === "person" && details.slot === "notes")
          outcomes.push(String(details.outcome));
      full = entries.length === 1000;
      since = next;
    }
    return [...outcomes];
  };
  /**
   * The app on this home, as the person's commands reach it: the gateway's own /api socket, over
   * the person's channel, at the address and with the token the home records.
   */
  const standInApp = async () => {
    const own = await openChannel({ hubUrl: url, actorId: "person", credential });
    const server = new WebSocketServer({ host: "127.0.0.1", port: 0, path: "/api" });
    await new Promise((resolve) => server.once("listening", resolve));
    t.after(() => {
      server.close();
      own.close();
    });
    server.on("connection", (socket) => {
      const served = serveSocket(
        { send: (text) => socket.send(text), close: (code, reason) => socket.close(code, reason) },
        {
          person: {
            call: (slot, method, input) => own.call(slot, method, input),
            subscribe: () => () => {},
          },
        },
      );
      socket.on("message", (data) => served.receive(String(data)));
      socket.on("close", () => served.closed());
    });
    const app = {
      url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
      token: "the cli's token",
    };
    writeFileSync(join(home, "app.json"), JSON.stringify({ url: app.url, pid: process.pid }));
    writeFileSync(join(home, "cli-token"), `${app.token}\n`);
    return app;
  };
  return {
    home,
    management,
    joins,
    connected,
    until,
    leftOlder,
    asked,
    standInApp,
    /** What the command says of the Hub's refusal, as it always has. */
    refusal: `Refused (version_mismatch): notes and Management (${management.actorId})'s notes are at different versions of notes@1; calls go through again once both declare the same version.\n`,
  };
}

/** person-cli's call as the person's command makes it, with a bound only a test gives. */
const personCli = import.meta.resolve("@agentorg/person-cli");
const bounded = (ms: number, home: string, app?: { url: string; token: string }) =>
  new Promise<{ code: number; out: string; err: string }>((resolve) => {
    const script = `
      const [cli, ms, home, url, token] = process.argv.slice(1);
      const { asPerson, throughApp } = await import(cli);
      const call = { slot: "notes", method: "write", input: { text: "hi" } };
      if (url) await throughApp({ url, token }, call, Number(ms));
      else await asPerson(home, call, Number(ms));`;
    const args = [personCli, String(ms), home, ...(app ? [app.url, app.token] : [])];
    execFile(process.execPath, ["--input-type=module", "-e", script, ...args], (error, out, err) =>
      resolve({ code: error ? Number(error.code ?? 1) : 0, out, err }),
    );
  });

test("refused as at another version while its provider is yet to join, a call waits without a word, and goes through once it has", async (t) => {
  const hub = await atAnotherVersion(t);
  for (const way of ways) {
    if (way === "the app") await hub.standInApp();
    const before = (await hub.asked()).length;
    const call = run(...writeNotes, "--home", hub.home);
    await hub.until("the call refused", async () => (await hub.asked()).length > before);
    const joined = await hub.joins(notes);
    assert.deepEqual(await call, { code: 0, out: '{\n  "n": 2\n}\n', err: "" }, way);
    // Refused while Management was away, asked again, and through once it joined.
    const outcomes = (await hub.asked()).slice(before);
    assert.deepEqual(outcomes, [...outcomes.slice(1).map(() => "refused"), "ok"], way);
    assert.ok(outcomes.length >= 2, way);
    joined.close();
    await hub.leftOlder();
  }
});

test("past its bound, the call says the Hub's refusal as it always has, and exits 1", async (t) => {
  const hub = await atAnotherVersion(t);
  for (const way of ways) {
    const app = way === "the app" ? await hub.standInApp() : undefined;
    const before = (await hub.asked()).length;
    const started = performance.now();
    const refused = await bounded(1_000, hub.home, app);
    const took = performance.now() - started;
    assert.deepEqual(refused, { code: 1, out: "", err: hub.refusal }, way);
    // Asked again through the bound, and refused each time.
    const outcomes = (await hub.asked()).slice(before);
    assert.ok(outcomes.length >= 3, `${way}: ${outcomes.join()}`);
    assert.deepEqual(new Set(outcomes), new Set(["refused"]), way);
    assert.ok(took >= 1_000, `${way}: ${took} ms`);
  }
});

test("a refusal that can't pass fails at once: the same one with the provider there, or another", async (t) => {
  const hub = await atAnotherVersion(t);
  // Management there, at the older version: the two ends really differ.
  await hub.joins(notesBefore);
  await hub.until("Management there", () => hub.connected(hub.management.actorId));
  for (const way of ways) {
    if (way === "the app") await hub.standInApp();
    // Its bound is 30 s.
    let started = performance.now();
    assert.deepEqual(
      await run(...writeNotes, "--home", hub.home),
      { code: 1, out: "", err: hub.refusal },
      way,
    );
    assert.ok(performance.now() - started < 10_000, way);
    started = performance.now();
    const other = await run("call", "actors", "get", '{"actorId":"nobody"}', "--home", hub.home);
    assert.equal(other.code, 1, way);
    assert.match(other.err, /^Refused \(unknown\): /, way);
    assert.ok(performance.now() - started < 10_000, way);
  }
});
