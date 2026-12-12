import assert from "node:assert/strict";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { AgentData } from "../src/data.ts";

function setup(t: test.TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "agent-state-"));
  const path = join(dir, "agent-state.db");
  let data = new AgentData(path);
  t.after(() => {
    data.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return {
    data,
    path,
    reopen() {
      data.close();
      data = new AgentData(path);
      return data;
    },
  };
}

test("a new assignment invalidates every operation of the previous handle, including after a move back", async (t) => {
  const { data, path, reopen } = setup(t);
  if (process.platform !== "win32") assert.equal(statSync(path).mode & 0o777, 0o600);
  const agent = "first",
    executor = "A";
  const record = {
    agent,
    executor,
    creatable: "assistant",
    instructions: "remember",
    answers: {},
    stopped: true,
  };
  data.save(record);
  data.register(executor, true);
  const key = "dialog";
  const previous = data.assign(agent);
  await previous.set({ key, value: ["hi"] });
  const next = data.assign(agent);
  await assert.rejects(previous.get({ key }), /expired/);
  await assert.rejects(previous.list({}), /expired/);
  await assert.rejects(previous.set({ key, value: "stale" }), /expired/);
  await assert.rejects(previous.delete({ key }), /expired/);
  assert.deepEqual(await next.get({ key }), { value: ["hi"] });
  data.revoke(agent);
  const back = data.assign(agent);
  await assert.rejects(next.set({ key, value: null }), /expired/);
  await assert.rejects(previous.get({ key }), /expired/);
  const resumed = reopen();
  await assert.rejects(back.get({ key }), /expired/);
  assert.deepEqual(resumed.agents(), [record]);
  assert.deepEqual(resumed.computers(), [executor]);
  assert.deepEqual(await resumed.assign(agent).get({ key }), { value: ["hi"] });
  resumed.register(executor, false);
  assert.deepEqual(resumed.computers(), []);
});
test("a plugin prefix is literal, paging is exclusive and retirement affects only its agent", async (t) => {
  const { data } = setup(t);
  const a = data.assign("first"),
    b = data.assign("second");
  const prefix = "plugin/%_/";
  const key = `${prefix}a`;
  for (const k of [`${prefix}b`, "plugin/zz/other", key, "activity"])
    await a.set({ key: k, value: { saved: true } });
  await b.set({ key, value: null });
  const first = await a.list({ prefix, limit: 1 });
  assert.deepEqual(first, { keys: [key], next: key });
  assert.deepEqual(await a.list({ prefix, after: key }), {
    keys: [`${prefix}b`],
    next: null,
  });
  await assert.rejects(a.list({ limit: 0 }), RangeError);
  await assert.rejects(a.list({ limit: 1001 }), RangeError);
  assert.deepEqual(await a.delete({ key: "activity" }), { deleted: true });
  assert.deepEqual(await a.delete({ key: "activity" }), { deleted: false });
  data.remove("first");
  await assert.rejects(a.get({ key }), /expired/);
  assert.deepEqual(data.read("first", key), {});
  assert.deepEqual(await b.get({ key }), { value: null });
});
