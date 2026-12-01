// The bundled agent provider's parts that need no Hub. Its tests against a real Hub are the app's,
// in packages/app/test/agent-provider.test.ts, where the provider meets the Hub.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createLocalStore } from "../src/local-store.ts";
import { withoutOf } from "../src/provider.ts";

test("what a running agent's status says of the plugins it runs without: a sentence each, a line each, in the order named, within 2,000 characters", () => {
  assert.equal(withoutOf([]), undefined);
  assert.equal(
    withoutOf([
      { name: "memory", why: "didn't load", said: "Its lines couldn't be read." },
      { name: "search", why: "not carried" },
      { name: "counting", why: "needs a service" },
      { name: "keys", why: "didn't load", said: "API key missing" },
    ]),
    [
      "It runs without memory: its lines couldn't be read.",
      "It runs without search: this provider doesn't carry it.",
      "It runs without counting: it needs a service none of its plugins provides.",
      "It runs without keys: API key missing.",
    ].join("\n"),
  );
  // Whole lines while they fit; a first line too long for it alone is cut to fit.
  const long = { name: "long", why: "didn't load" as const, said: "x".repeat(1990) };
  const short = { name: "search", why: "not carried" as const };
  assert.equal(withoutOf([short, long]), "It runs without search: this provider doesn't carry it.");
  assert.equal(withoutOf([long, short])?.length, 2000);
});

test("the local store answers as kv@1: JSON values, ordered keys, pages", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "agentorg-kv-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = createLocalStore(dir);
  assert.deepEqual(await store.get({ key: "none" }), {});
  assert.deepEqual(await store.list({}), { keys: [], next: null });
  assert.deepEqual(await store.delete({ key: "none" }), { deleted: false });
  await store.set({ key: "msg/2", value: { a: 1 } });
  await store.set({ key: "msg/1", value: null });
  await store.set({ key: "other", value: "x" });
  assert.deepEqual(await store.get({ key: "msg/2" }), { value: { a: 1 } });
  assert.deepEqual(await store.get({ key: "msg/1" }), { value: null });
  assert.deepEqual(await store.list({ prefix: "msg/", limit: 1 }), {
    keys: ["msg/1"],
    next: "msg/1",
  });
  assert.deepEqual(await store.list({ prefix: "msg/", limit: 1, after: "msg/1" }), {
    keys: ["msg/2"],
    next: null,
  });
  assert.deepEqual(await store.delete({ key: "other" }), { deleted: true });
  assert.deepEqual(await store.get({ key: "other" }), {});
});
