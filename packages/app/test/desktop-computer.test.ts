import assert from "node:assert/strict";
import { ChildProcess } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { type TestContext } from "node:test";
import { pathToFileURL } from "node:url";
import { startDesktopComputer } from "../src/desktop-computer.ts";

type Reply = "matching" | "wrong-child" | "wrong-action" | "changed-record";

// A physical, inert role copy exercises the real parent/child pipe. Its service
// has no socket, no control key and no connector side effects.
function pack(root: string, revision = "0.0.42-desktop.1", reply?: Reply) {
  function put(name: string, body: string) {
    const path = join(root, name);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, body);
  }
  put("package.json", JSON.stringify({ type: "module" }));
  put("desktop.json", `${JSON.stringify({ revision: "0.0.42-desktop.1", openapi: "0.0.42" })}\n`);
  for (const name of ["computer", "computer-sdk"]) {
    const pkg = {
      name: `@agentorg/${name}`,
      version: "0.0.42",
      type: "module",
      bin: { agentcomputer: "dist/agentcomputer.js" },
    };
    put(`node_modules/@agentorg/${name}/package.json`, JSON.stringify(pkg));
  }
  put("node_modules/@agentorg/computer-sdk/dist/connector/desktop.js", "export {};");
  put(
    "node_modules/@agentorg/computer/dist/agentcomputer.js",
    `
    import { readdirSync, writeFileSync } from "node:fs";
    const data = process.cwd();
    if (JSON.stringify(process.argv.slice(2)) !==
      JSON.stringify(["serve","--lend","--listen","127.0.0.1:0","--data",data]) ||
      process.env.HOME !== data || process.env.TMPDIR !== data ||
      process.env.PATH !== "" || readdirSync(data).length) process.exit(1);
    process.on("disconnect", () => process.exit(0));
    process.on("SIGTERM", () => process.exit(0));
    process.on("message", ({type, id}) => {
      const reply = ${JSON.stringify(reply)};
      if (!reply) process.exit(1);
      if (reply === "changed-record") writeFileSync("server.json", "{}");
      process.send({
        type: reply === "wrong-action" ? "grant" : type,
        id: reply === "wrong-child" ? "act_0000000000000002" : id,
        ok: true,
      });
    });
    writeFileSync("server.json", JSON.stringify({url:"http://127.0.0.1:41234",pid:process.pid}),{mode:0o600});
    process.send({type:"ready", port:41234, revision:${JSON.stringify(revision)}});
  `,
  );
  const source = join(root, "dist", "src");
  mkdirSync(source, { recursive: true });
  for (const file of ["computer-service.js", "desktop-computer.js", "work-folders.js"])
    copyFileSync(new URL(`../src/${file}`, import.meta.url), join(source, file));
  return import(pathToFileURL(join(source, "desktop-computer.js")).href) as Promise<{
    startDesktopComputer: typeof startDesktopComputer;
  }>;
}

function serviceRole(root: string) {
  const url = pathToFileURL(join(root, "dist", "src", "computer-service.js"));
  return import(url.href) as Promise<typeof import("../src/computer-service.ts")>;
}

function fixture(t: TestContext) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "desktop-computer-")));
  const home = join(root, "authority");
  mkdirSync(home, { mode: 0o700 });
  const stop = new AbortController();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return { root, home, stop, start: () => startDesktopComputer({ home, signal: stop.signal }) };
}

test("a linked home or service directory fails before writing through it", async (t) => {
  const { root, home, stop, start } = fixture(t);
  const alias = join(root, "alias");
  symlinkSync(home, alias);
  await assert.rejects(startDesktopComputer({ home: alias, signal: stop.signal }));
  assert.deepEqual(readdirSync(home), []);
  const outside = join(root, "sibling");
  mkdirSync(outside, { mode: 0o700 });
  symlinkSync(outside, join(home, "computer"));
  await assert.rejects(start());
  assert.deepEqual(readdirSync(outside), []);
});

test("cancellation before startup leaves the home untouched", async (t) => {
  const { home, stop, start } = fixture(t);
  stop.abort();
  await assert.rejects(start());
  assert.deepEqual(readdirSync(home), []);
});

test("the desktop starts its exact service alone and leaves previous generations untouched", async (t) => {
  const { root, home, stop } = fixture(t);
  const role = await pack(root);
  const folder = join(home, "computer", "service");
  const stale = join(folder, "previous");
  mkdirSync(stale, { recursive: true, mode: 0o700 });
  const old = join(stale, "server.json");
  writeFileSync(old, "unrelated", { mode: 0o600 });
  const running = await role.startDesktopComputer({ home, signal: stop.signal });
  try {
    const current = readdirSync(folder).filter((file) => file !== "previous");
    assert.equal(current.length, 1);
    const data = join(folder, current[0] as string);
    assert.ok(existsSync(join(data, "server.json")));
    assert.ok(!existsSync(join(data, "switches.json")));
    assert.ok(!existsSync(join(data, "computers.json")));
    stop.abort();
    await running.closed;
  } finally {
    await running.close();
  }
  await Promise.all([running.close(), running.close()]);
  assert.deepEqual(readdirSync(folder), ["previous"]);
  assert.equal(readFileSync(old, "utf8"), "unrelated");
});

test("a stop during startup drains the owned child and removes its generation", async (t) => {
  const { root, home, stop } = fixture(t);
  const role = await pack(root);
  const startup = role.startDesktopComputer({ home, signal: stop.signal });
  stop.abort();
  await assert.rejects(startup);
  assert.deepEqual(readdirSync(join(home, "computer", "service")), []);
});

test("a different child revision fails closed and is never adopted", async (t) => {
  const { root, home, stop } = fixture(t);
  const role = await pack(root, "0.0.42-desktop.2");
  await assert.rejects(role.startDesktopComputer({ home, signal: stop.signal }));
  assert.deepEqual(readdirSync(join(home, "computer", "service")), []);
});

test("only an exact retirement reply from the original service is accepted", async (t) => {
  for (const reply of ["matching", "wrong-child", "wrong-action", "changed-record"] as const) {
    const { root, home, stop } = fixture(t);
    await pack(root, undefined, reply);
    const role = await serviceRole(root);
    const service = await role.startComputerService(home, stop.signal, () => {});
    try {
      const retired = await service.request({ type: "retire", id: "act_0000000000000001" });
      assert.equal(retired, reply === "matching", reply);
      assert.equal(service.signal.aborted, reply !== "matching", reply);
    } finally {
      service.stop();
      await service.closed;
    }
  }
});

test("a private IPC child's exit suffices even without a subsequent close event", async (t) => {
  const { root, home, stop } = fixture(t);
  await pack(root);
  const role = await serviceRole(root);
  const emit = ChildProcess.prototype.emit;
  let observed!: () => void;
  const exited = new Promise<void>((resolve) => {
    observed = resolve;
  });
  t.mock.method(
    ChildProcess.prototype,
    "emit",
    function (this: ChildProcess, event: string, ...args: unknown[]) {
      const owned = this.spawnargs?.at(-1) === home;
      if (owned && event === "close") return false;
      const accepted = Reflect.apply(emit, this, [event, ...args]);
      if (owned && event === "exit") observed();
      return accepted;
    },
  );
  const service = await role.startComputerService(home, stop.signal, () => {});
  let confirmed = false;
  void service.closed.then(() => {
    confirmed = true;
  });
  service.stop();
  await exited;
  assert.ok(confirmed);
});

test("a replaced home fails shutdown and preserves both generations", async (t) => {
  const { root, home, stop } = fixture(t);
  const role = await pack(root);
  const previous = join(root, "previous");
  writeFileSync(join(home, "sentinel"), "original");
  const running = await role.startDesktopComputer({ home, signal: stop.signal });
  try {
    renameSync(home, previous);
    mkdirSync(home, { mode: 0o700 });
    writeFileSync(join(home, "sentinel"), "replacement");
  } finally {
    stop.abort();
    await assert.rejects(running.close());
  }
  assert.equal(readFileSync(join(previous, "sentinel"), "utf8"), "original");
  assert.equal(readFileSync(join(home, "sentinel"), "utf8"), "replacement");
  assert.deepEqual(readdirSync(home), ["sentinel"]);
});
