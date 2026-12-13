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
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { homeRefusal } from "../src/home.ts";
import { openHub } from "../src/hub.ts";

function setup(t: test.TestContext) {
  const root = mkdtempSync(join(tmpdir(), "coordinator-home-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return join(root, "home");
}

test("checking a new or 0.0.5 home needs no registry and writes nothing", (t) => {
  const home = setup(t);
  assert.equal(homeRefusal(home), undefined);
  assert(!existsSync(home));
  mkdirSync(home);
  writeFileSync(join(home, "hub.db"), "earlier Hub");
  writeFileSync(join(home, "storage.db"), "earlier storage");
  assert.equal(homeRefusal(home), undefined);
  assert.deepEqual(readdirSync(home).sort(), ["hub.db", "storage.db"]);
  const agents = join(home, "programs", "agents");
  mkdirSync(agents, { recursive: true });
  writeFileSync(join(agents, "unrelated"), "keep");
  assert.equal(homeRefusal(home), undefined);
  assert.deepEqual(readdirSync(agents), ["unrelated"]);
});

test("an empty or damaged registry prevents opening even a mixed home", async (t) => {
  const home = setup(t);
  const agents = join(home, "programs", "agents");
  mkdirSync(agents, { recursive: true });
  const registry = join(agents, "agents.json");
  const state = join(home, "programs", "agent-state.db");
  writeFileSync(state, "keep");
  for (const text of ["", "{"]) {
    writeFileSync(registry, text);
    await assert.rejects(openHub({ home }), {
      message:
        "This home contains executor-owned agents. Preserve it and start the coordinator in a new home.",
    });
    assert.deepEqual(readdirSync(home), ["programs"]);
    assert.equal(readFileSync(registry, "utf8"), text);
    assert.equal(readFileSync(state, "utf8"), "keep");
  }
});
