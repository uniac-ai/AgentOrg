import assert from "node:assert/strict";
import fs, {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { homeRefusal } from "../src/home.ts";
import { openHub } from "../src/hub.ts";

const preserved =
  "This home contains executor-owned agents. Preserve it and start the coordinator in a new home.";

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
      message: preserved,
    });
    assert.deepEqual(readdirSync(home), ["programs"]);
    assert.equal(readFileSync(registry, "utf8"), text);
    assert.equal(readFileSync(state, "utf8"), "keep");
  }
});

for (const link of ["agents.json", "programs"]) {
  test("a dangling " + link + " link is not an absent registry", (t) => {
    const home = setup(t);
    const parent = link === "programs" ? home : join(home, "programs", "agents");
    mkdirSync(parent, { recursive: true });
    const path = join(parent, link);
    symlinkSync("missing", path, link === "programs" ? "dir" : "file");
    assert.equal(homeRefusal(home), preserved);
    assert.deepEqual(readdirSync(parent), [link]);
    assert.equal(readlinkSync(path), "missing");
  });
}

test("a working directory link with no registry stays eligible", (t) => {
  const home = setup(t);
  const target = join(home, "target");
  mkdirSync(target, { recursive: true });
  symlinkSync("target", join(home, "programs"), "dir");
  assert.equal(homeRefusal(home), undefined);
  assert.deepEqual(readdirSync(target), []);
});

test("an inaccessible registry cannot be treated as missing", (t) => {
  const home = setup(t);
  const agents = join(home, "programs", "agents");
  mkdirSync(agents, { recursive: true });
  const denied = t.mock.method(fs, "lstatSync", () => {
    throw Object.assign(new Error("denied"), { code: "EACCES" });
  });
  assert.equal(homeRefusal(home), preserved);
  denied.mock.restore();
  assert.deepEqual(readdirSync(agents), []);
});
