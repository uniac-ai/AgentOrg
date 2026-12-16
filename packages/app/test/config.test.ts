import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { checkDesktopHome, configOf, coordinatorHome, coordinatorOptions } from "../src/config.ts";
import { folders } from "./distribution-folders.ts";

const home = resolve("example");
const coordinator = "http://127.0.0.1:43123";

test("an omitted coordinator port keeps the Gateway's restart choice, explicit zero asks for a free port", () => {
  for (const mode of ["local", "coordinator"]) {
    assert.deepEqual(configOf({ mode, home }), { mode, home });
    for (const port of [0, 43123])
      assert.deepEqual(configOf({ mode, home, port }), { mode, home, port });
  }
  assert.deepEqual(configOf({ mode: "connect", home, coordinator }), {
    mode: "connect",
    home,
    coordinator,
    port: 0,
  });
});

test("local and extracted coordinators require the same fresh or marked home", (t) => {
  const root = mkdtempSync(join(tmpdir(), "coordinator-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const folder = join(root, "coordinator");
  const marker = join(folder, ".agentorg-coordinator");
  assert.equal(coordinatorHome(folder), folder);
  assert.equal(readFileSync(marker, "utf8"), "1\n");
  mkdirSync(join(folder, "programs"));
  assert.equal(coordinatorHome(folder), folder);
  assert.throws(() => coordinatorHome(root), /new directory/);
  assert.deepEqual(readdirSync(root), ["coordinator"]);
  writeFileSync(marker, "invalid");
  assert.throws(() => coordinatorHome(folder), /unsupported/);
  assert.equal(readFileSync(marker, "utf8"), "invalid");
});

test("both coordinator entries validate the frontend and role before writing a marker", (t) => {
  const { root, home, frontend, version } = folders(t);
  for (const mode of ["local", "coordinator"]) {
    const options = configOf({ mode, home });
    assert.throws(() => coordinatorOptions(options, root, "different"), /versions differ/);
    assert.throws(
      () => coordinatorOptions(configOf({ mode, home: join(frontend, "data") }), root, version),
      /outside/,
    );
    assert(!existsSync(home));
  }
  for (const mode of ["frontend", "provider", "connect"]) {
    const options = configOf({ mode, home, coordinator });
    assert.throws(() => coordinatorOptions(options, root, version), /coordinator configuration/);
    assert(!existsSync(home));
  }
  rmSync(join(frontend, "app.js"));
  assert.throws(() => coordinatorOptions(configOf({ mode: "local", home }), root, version));
  assert(!existsSync(home));
  const config = configOf({ mode: "coordinator", home, noFrontend: true, port: 0 });
  const prepared = coordinatorOptions(config, root, version);
  assert.equal(prepared.home, home);
  assert.equal(prepared.frontend, undefined);
  assert.equal(prepared.port, 0);
  assert.deepEqual(readdirSync(home), [".agentorg-coordinator"]);
});

test("local setup checks every child root before writing the coordinator marker", (t) => {
  const { root, home, version } = folders(t);
  const options = configOf({ mode: "local", home });
  mkdirSync(home);
  for (const name of ["coordinator", "provider", "computer"]) {
    const file = join(home, name);
    writeFileSync(file, "unrelated");
    assert.throws(() => coordinatorOptions(options, root, version), /separate private/);
    assert.deepEqual(readdirSync(home), [name]);
    assert.equal(readFileSync(file, "utf8"), "unrelated");
    rmSync(file);
  }
  const prepared = coordinatorOptions(options, root, version);
  assert.equal(prepared.home, join(home, "coordinator"));
  assert.equal(prepared.port, undefined);
  assert.deepEqual(readdirSync(home), ["coordinator"]);
});

for (const child of ["provider", "computer"]) {
  for (const prior of ["missing", "empty"]) {
    test(`Local refuses a ${prior} coordinator with a retained ${child} before writing`, (t) => {
      const { root, home, version } = folders(t);
      const kept = join(home, child);
      mkdirSync(kept, { recursive: true, mode: 0o700 });
      writeFileSync(join(kept, "prior"), "kept");
      const folder = join(home, "coordinator");
      if (prior === "empty") mkdirSync(folder, { mode: 0o700 });
      const before = readdirSync(home, { recursive: true });
      const config = configOf({ mode: "local", home });
      assert.throws(() => coordinatorOptions(config, root, version), /existing coordinator/);
      assert.deepEqual(readdirSync(home, { recursive: true }), before);
      assert.equal(readFileSync(join(kept, "prior"), "utf8"), "kept");
    });
  }
}

test("Local can resume setup interrupted before its marker or before starting programs", (t) => {
  const { root, home, version } = folders(t);
  const folder = join(home, "coordinator");
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  const config = configOf({ mode: "local", home });
  for (let attempt = 0; attempt < 2; attempt++) {
    assert.equal(coordinatorOptions(config, root, version).home, folder);
    assert.equal(readFileSync(join(folder, ".agentorg-coordinator"), "utf8"), "1\n");
  }
});

test("native host rejects substituted homes and linked markers before setup", (t) => {
  const { home: folder } = folders(t);
  mkdirSync(folder, { mode: 0o700 });
  const home = realpathSync.native(folder);
  checkDesktopHome(home, true);
  symlinkSync(home, join(home, "alias"));
  for (const local of [true, false])
    assert.throws(() => checkDesktopHome(join(home, "alias", "new"), local));
  const child = join(home, "coordinator");
  mkdirSync(child, { mode: 0o700 });
  writeFileSync(join(home, "prior"), "1\n");
  symlinkSync(join(home, "prior"), join(child, ".agentorg-coordinator"));
  assert.throws(() => checkDesktopHome(home, true), /marker/);
  assert.equal(readFileSync(join(home, "prior"), "utf8"), "1\n");
  assert.deepEqual(readdirSync(child), [".agentorg-coordinator"]);
});

test("detached roles take one canonical HTTPS or explicit loopback origin", () => {
  for (const mode of ["provider", "frontend", "connect"]) {
    for (const origin of [
      coordinator,
      "https://coordinator.invalid:8443",
      "https://coordinator.invalid:7731",
      "http://127.0.0.1:7731",
    ])
      assert.equal(configOf({ mode, home, coordinator: origin }).mode, mode);
    for (const origin of [
      "http://coordinator.invalid",
      "http://localhost:4000",
      "http://127.0.0.1",
      "http://127.1:4000",
      "http://127.0.0.1:0",
      "https://COORDINATOR.invalid",
      "https://coordinator.invalid:0",
      "https://user@coordinator.invalid",
      `${coordinator}/`,
      `${coordinator}?`,
      `${coordinator}#extra`,
      `${coordinator}/api`,
    ])
      assert.throws(() => configOf({ mode, home, coordinator: origin }), /configuration/);
  }
});

test("static configuration rejects pairing material and cross-role options without echo", () => {
  for (const values of [
    { mode: "connect", home, coordinator, code: "unexpected" },
    { mode: "local", home, coordinator },
    { mode: "provider", home, coordinator, frontend: home },
    { mode: "frontend", home, coordinator, name: "unexpected" },
    { mode: "coordinator", home, publicOrigin: coordinator },
    { mode: "coordinator", home, port: 65536 },
    { mode: "coordinator", home, frontend: home, noFrontend: true },
    { mode: "provider", home, coordinator, name: "  " },
    { mode: "local", home: "" },
    { mode: "connect", home },
    { mode: "local", home, assistant: true },
    { mode: "coordinator", home, workFolders: true },
    { mode: "local", home, embeddedOnly: true },
    { mode: "connect", home, coordinator, computer: true },
  ])
    assert.throws(() => configOf(values), { message: "Invalid AgentOrg configuration." });
});
