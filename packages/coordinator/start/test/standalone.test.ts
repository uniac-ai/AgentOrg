import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { get } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { startCoordinator } from "../src/index.ts";

function setup(t: test.TestContext) {
  const root = mkdtempSync(join(tmpdir(), "coordinator-"));
  t.after(() => rmSync(root, { force: true, recursive: true }));
  const home = join(root, "home");
  const frontend = join(root, "page");
  mkdirSync(frontend);
  writeFileSync(join(frontend, "index.html"), "Test page");
  return { home, frontend, version: "0.0.1", port: 0 };
}

function pageAt(url: string) {
  return new Promise<{ status?: number; text: string }>((done, fail) => {
    get(url, { agent: false }, (response) => {
      let text = "";
      response.setEncoding("utf8");
      response.on("data", (chunk) => {
        text += chunk;
      });
      response.once("error", fail);
      response.once("end", () => done({ status: response.statusCode, text }));
    }).once("error", fail);
  });
}

test("a page with another contract is refused before opening the home", async (t) => {
  const options = setup(t);
  writeFileSync(join(options.frontend, "frontend.json"), JSON.stringify({ contract: 99 }));
  await assert.rejects(startCoordinator(options), /contract 99/);
  assert(!existsSync(options.home));
});

test("the coordinator serves a page with management, placement and MCP, keeping both across starts", async (t) => {
  const options = setup(t);
  const ids = new Set<string>();
  for (let attempt = 0; attempt < 2; attempt++) {
    const app = await startCoordinator(options);
    try {
      assert.match(app.url, /^http:\/\/127\.0\.0\.1:\d+$/);
      assert.deepEqual(await pageAt(app.url), { status: 200, text: "Test page" });
      const programs = await app.firstRun;
      assert(programs);
      ids.add(programs.management);
      ids.add(programs.mcp);
      const identities = readdirSync(join(options.home, "programs")).filter((name) =>
        name.endsWith(".identity"),
      );
      assert.deepEqual(identities.sort(), [
        "management.identity",
        "mcp.identity",
        "placement.identity",
      ]);
    } finally {
      await app.close();
    }
    for (const file of ["hub.lock", "app.json", "url", "cli-token"])
      assert(!existsSync(join(options.home, file)), file);
  }
  assert.equal(ids.size, 2);
});

test("embedded Local preserves dormant browser state and the same management identity", async (t) => {
  const options = setup(t);
  mkdirSync(options.home);
  const file = join(options.home, "sessions.json");
  const prior = JSON.stringify({ at: "http://127.0.0.1:31001", hashes: ["dormant"] });
  writeFileSync(file, prior);
  const managers = new Set<string>();
  for (let boot = 0; boot < 2; boot++) {
    const app = await startCoordinator({ ...options, embeddedOnly: true, port: undefined });
    try {
      const programs = await app.firstRun;
      assert(programs);
      managers.add(programs.management);
      assert.throws(() => app.signInUrl());
      assert.equal(typeof app.embeddedTicket(), "string");
    } finally {
      await app.close();
    }
    assert.equal(readFileSync(file, "utf8"), prior);
  }
  assert.equal(managers.size, 1);
});

test("a failed management start leaves no gateway or locked home", async (t) => {
  const options = setup(t);
  const folder = join(options.home, "programs");
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, "management"), "not a directory");
  await assert.rejects(startCoordinator(options), /coordinator/i);
  for (const file of ["hub.lock", "app.json", "url", "cli-token"])
    assert(!existsSync(join(options.home, file)), file);
});

test("a home with executor-owned agents is refused without modifying its data", async (t) => {
  const options = setup(t);
  const folder = join(options.home, "programs", "agents");
  mkdirSync(folder, { recursive: true });
  const registry = join(folder, "agents.json");
  const original = JSON.stringify({ agent: "old" });
  writeFileSync(registry, original);
  await assert.rejects(startCoordinator(options), /executor-owned agents/);
  assert.deepEqual(readdirSync(options.home), ["programs"]);
  assert.deepEqual(readdirSync(join(options.home, "programs")), ["agents"]);
  assert.equal(readFileSync(registry, "utf8"), original);
});
