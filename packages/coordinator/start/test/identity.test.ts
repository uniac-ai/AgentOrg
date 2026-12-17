import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { programKit } from "../src/programs.ts";

function setup(t: test.TestContext) {
  const root = mkdtempSync(join(tmpdir(), "program-identity-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const actors: { actorId: string; state: string }[] = [];
  const person = {
    async call(slot: string, method: string) {
      assert.equal(slot, "actors");
      if (method === "list") return { actors };
      assert.equal(method, "create");
      const actorId = `actor-${actors.length}`;
      actors.push({ actorId, state: "created" });
      return { actorId, credential: "" };
    },
  };
  return { root, actors, start: () => programKit(person, { root, hubUrl: "", log() {} }) };
}

test("only the start that saved a missing identity knows it as new", async (t) => {
  const { start } = setup(t);
  const first = start();
  const { actorId } = await first.identity("executor", "Executor", []);
  assert(first.firstIdentity(actorId));
  assert(!first.firstIdentity("unrelated"));
  // Interrupted before registration. A saved identity alone cannot authorize a retry.
  const again = start();
  assert.equal((await again.identity("executor", "Executor", [])).actorId, actorId);
  assert(!again.firstIdentity(actorId));
  const computer = await again.identity("computer", "Computers", []);
  assert(again.firstIdentity(computer.actorId));
  assert(!again.firstIdentity(actorId));
});

test("replacing a closed actor is not a first identity", async (t) => {
  const { actors, start } = setup(t);
  const original = await start().identity("computer", "Computers", []);
  const old = actors[0];
  assert(old);
  old.state = "closed";
  const next = start();
  const replacement = await next.identity("computer", "Computers", []);
  assert.notEqual(replacement.actorId, original.actorId);
  assert(!next.firstIdentity(original.actorId));
  assert(!next.firstIdentity(replacement.actorId));
});

test("creating the actor is insufficient when saving its identity fails", async (t) => {
  const { root, actors, start } = setup(t);
  const kit = start();
  mkdirSync(join(root, "executor.identity.tmp"));
  await assert.rejects(kit.identity("executor", "Executor", []));
  const actor = actors[0];
  assert(actor);
  assert(!kit.firstIdentity(actor.actorId));
});
