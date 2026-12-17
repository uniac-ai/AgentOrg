// Synthetic enrollment in disposable homes, with no provider, account or device connection.
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { isDeepStrictEqual } from "node:util";
import { HubState } from "@agentorg/hub";
import { PERSON } from "@agentorg/interfaces";
import { AgentData } from "../src/data.ts";
import { startCoordinator } from "../src/index.ts";

function setup(t: test.TestContext, embeddedOnly: boolean) {
  const dir = mkdtempSync(join(tmpdir(), "enrollment-start-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const frontend = join(dir, "page");
  mkdirSync(frontend);
  writeFileSync(join(frontend, "index.html"), "Test");
  return { home: join(dir, "home"), version: "0.0.1", frontend, embeddedOnly, enrollment: true };
}

function snapshot(home: string) {
  return ["", ...readdirSync(home, { recursive: true, encoding: "utf8" }).sort()].map((entry) => {
    const path = join(home, entry);
    const info = lstatSync(path, { bigint: true });
    const { ino, mode, ctimeNs, mtimeNs } = info;
    const bytes = info.isFile() ? readFileSync(path) : undefined;
    return { entry, ino, mode, ctimeNs, mtimeNs, bytes };
  });
}

// An earlier completed desktop pair and, optionally, the exact unsigned pending shape.
async function previous(t: test.TestContext, embedded: boolean, mixed: boolean) {
  const options = setup(t, embedded);
  const { home } = options;
  const app = await startCoordinator({ ...options, port: 0 });
  const origin = app.url;
  const actor = (name: string) => app.hub.state.createActor(PERSON, { name }).actorId;
  const pair = () => ({
    id: randomUUID(),
    executor: actor("Executor"),
    chatgpt: actor("Model"),
    name: "Mac",
    origin,
  });
  const digest = () => createHash("sha256").update(randomUUID()).digest("base64url");
  const activation = { digest: digest(), role: "desktop" };
  const devices = join(home, "devices.json");
  try {
    const provider = pair();
    const rows: object[] = [
      { id: randomUUID(), role: "owner", name: "Mac", origin, hash: digest(), activation },
      { ...provider, role: "provider", activation },
    ];
    if (mixed) rows.push({ ...pair(), role: "pending" });
    return { options, origin, provider, devices, rows, agent: actor("Existing") };
  } finally {
    await app.close();
  }
}

for (const desktop of [false, true]) {
  const mode = desktop ? "embedded" : "detached";
  test(`${mode} refuses an unsigned interruption before opening or changing the home`, async (t) => {
    const { options, provider, devices, rows, agent } = await previous(t, desktop, true);
    const { home } = options;
    writeFileSync(devices, JSON.stringify(rows), { mode: 0o600 });
    for (const name of ["url", "cli-token", "app.json"]) writeFileSync(join(home, name), "keep");
    const data = new AgentData(join(home, "programs", "agent-state.db"));
    try {
      data.save({
        agent,
        executor: provider.executor,
        creatable: "assistant",
        instructions: "",
        answers: {},
        stopped: true,
      });
    } finally {
      data.close();
    }
    const before = snapshot(home);
    const open = t.mock.method(HubState, "open");
    const lookup = t.mock.method(HubState.prototype, "actor");
    const retire = t.mock.method(HubState.prototype, "closeActor");
    await assert.rejects(
      startCoordinator(options).then((app) => app.close()),
      /device records|local enrollment address/,
    );
    assert.ok(isDeepStrictEqual(snapshot(home), before), "The refused home changed.");
    assert.equal(open.mock.callCount(), 0);
    assert.equal(lookup.mock.callCount() + retire.mock.callCount(), 0);
  });

  test(`${mode} preserves a completed pair without adding a computer`, async (t) => {
    const { options, origin, provider, devices, rows } = await previous(t, desktop, false);
    writeFileSync(devices, JSON.stringify(rows), { mode: 0o600 });
    const key = join(options.home, "pairing-key");
    const prior = readFileSync(key);
    const app = await startCoordinator({
      ...options,
      ...(!desktop && { port: Number(new URL(origin).port) }),
      workFolders: true,
      provideLocalComputer() {},
    });
    try {
      assert.equal(app.url, origin);
      const { state } = app.hub;
      for (const id of [provider.executor, provider.chatgpt])
        assert.notEqual(state.actor(id).state, "closed");
      assert(!state.actors().some(({ actorId }) => state.actorRoot(actorId)));
    } finally {
      await app.close();
    }
    assert(readFileSync(key).equals(prior));
    assert(readFileSync(devices, "utf8") === JSON.stringify(rows));
  });
}

test("startup without enrollment leaves unused device records alone", async (t) => {
  const options = setup(t, false);
  mkdirSync(options.home);
  const devices = join(options.home, "devices.json");
  writeFileSync(devices, "{", { mode: 0o600 });
  const app = await startCoordinator({ ...options, enrollment: false });
  await app.close();
  assert.equal(readFileSync(devices, "utf8"), "{");
});

test("incompatible home takes priority over enrollment inspection", async (t) => {
  const options = setup(t, true);
  const path = join(options.home, "programs", "agents");
  mkdirSync(path, { recursive: true });
  writeFileSync(join(path, "agents.json"), "{}");
  writeFileSync(join(options.home, "devices.json"), "{", { mode: 0o600 });
  const before = snapshot(options.home);
  await assert.rejects(
    startCoordinator({
      ...options,
      get enrollment(): boolean {
        throw new Error("Enrollment was inspected before home suitability.");
      },
    }).then((app) => app.close()),
    /executor-owned agents/,
  );
  assert.ok(isDeepStrictEqual(snapshot(options.home), before));
});
