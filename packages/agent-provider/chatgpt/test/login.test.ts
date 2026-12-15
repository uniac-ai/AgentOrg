import assert from "node:assert/strict";
import test from "node:test";
import { llmSession, PERSON, providerLogin } from "@agentorg/interfaces";
import { defineActor } from "@agentorg/sdk";
import { createTestContext } from "@agentorg/sdk/testing";
import { PENDING_FOR } from "../src/account.ts";
import type { Browser } from "../src/browser.ts";
import { serveChatGPT } from "../src/serve.ts";
import { fakeOpenAI } from "./fake-openai.ts";

const REDIRECT = "http://127.0.0.1:4321/oauth/chatgpt";

async function setup(t: test.TestContext) {
  const fake = await fakeOpenAI();
  const values = new Map<string, unknown>();
  const opened: { url: URL; finish: (callback: URL) => Promise<void>; signal: AbortSignal }[] = [];
  let unavailable = false;
  const browser: Browser = async (authorize, finish, signal) => {
    const url = await authorize(new URL(REDIRECT));
    if (unavailable) throw new Error(url.href);
    opened.push({ url, finish, signal });
  };
  let session: ReturnType<typeof serveChatGPT>;
  const actor = createTestContext(
    defineActor({
      exports: { plan: providerLogin, session: llmSession },
      start(ctx) {
        session = serveChatGPT(ctx.exports, {
          browser,
          fetch: (request) => fake.handle(request),
          log: ctx.log,
          store: {
            get: async ({ key }) => ({ value: values.get(key) as never }),
            set: async ({ key, value }) => {
              values.set(key, value);
              return {};
            },
            delete: async ({ key }) => ({ deleted: values.delete(key) }),
          },
        });
      },
    }),
  );
  await actor.start();
  const outside: unknown[] = [actor.emitted, actor.logs];
  const call = async (method: string, input = {}, caller: string = PERSON) => {
    try {
      const reply = await actor.call("plan", method, input, caller);
      outside.push(reply);
      return reply;
    } catch (error) {
      outside.push(String(error));
      throw error;
    }
  };
  const finish = async (decision: "allow" | "deny" = "allow") => {
    const active = opened.at(-1);
    assert.ok(active);
    await active.finish(new URL(await fake.authorize(active.url.href, decision)));
  };
  t.after(() => {
    session.stop();
    const visible = JSON.stringify(outside);
    assert.ok(!visible.includes("://") && !visible.includes(fake.options.email));
    for (const secret of fake.secrets) assert.ok(!visible.includes(secret));
    assert.ok(opened.every(({ signal }) => signal.aborted));
    for (const event of actor.emitted) {
      if (event.export !== "plan") continue;
      assert.equal(event.to, PERSON);
      assert.deepEqual(Object.keys(event.payload as object), ["state"]);
    }
  });
  return {
    actor,
    async session(method: string, input: object) {
      const result = await actor.call("session", method, input, "executor");
      outside.push(result);
      return result;
    },
    fake,
    call,
    finish,
    opened,
    stop: () => session.stop(),
    failOpen: () => {
      unavailable = true;
    },
  };
}

test("Plan is discoverable before sign-in and only the owner can request the local browser", async (t) => {
  const s = await setup(t);
  assert.deepEqual(await s.call("status"), { state: "signed_out" });
  for (const method of ["start", "status", "logout"])
    await assert.rejects(s.call(method, {}, "other"), { code: "forbidden" });
  await assert.rejects(s.call("start", { redirectUri: "elsewhere" }), { code: "invalid" });
  await assert.rejects(s.call("complete"), TypeError);
  assert.equal(s.fake.requests.length, 0);
  assert.equal(s.opened.length, 0);
  assert.deepEqual(await s.call("start"), {});
  assert.deepEqual(await s.call("status"), { state: "pending" });
  await assert.rejects(s.call("start"), { code: "state" });
  assert.equal(s.opened.length, 1);
  await s.finish();
  assert.deepEqual(await s.call("status"), { state: "signed_in" });
  assert.ok(s.opened[0]?.signal.aborted);
  assert.deepEqual(
    s.actor.emitted.map((event) => event.payload),
    [{ state: "pending" }, { state: "signed_in" }],
  );
  assert.equal(s.actor.logs.length, 0);
  assert.deepEqual(await s.session("models", {}), {
    models: [{ id: "gpt-test", name: "GPT Test" }],
  });
  const reply = (await s.session("respond", {
    requestId: "fixture",
    model: "gpt-test",
    instructions: "",
    input: [{ type: "message", role: "user", content: "Test" }],
  })) as { output: unknown };
  assert.deepEqual(reply.output, [{ type: "message", role: "assistant", content: "ok" }]);
  assert.deepEqual(await s.call("logout"), { revoked: true });
  assert.deepEqual(await s.call("status"), { state: "signed_out" });
  await assert.rejects(s.session("models", {}), { code: "not_signed_in" });
});

test("denial, expiry and a browser failure leave a retryable state without an automatic retry", async (t) => {
  const s = await setup(t);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  await s.call("start");
  await s.finish("deny");
  assert.deepEqual(await s.call("status"), { state: "failed" });
  await s.call("start");
  t.mock.timers.tick(PENDING_FOR);
  assert.ok(s.opened.at(-1)?.signal.aborted);
  await s.finish();
  assert.deepEqual(await s.call("status"), { state: "failed" });
  s.failOpen();
  await assert.rejects(s.call("start"), { code: "unavailable" });
  assert.deepEqual(await s.call("status"), { state: "failed" });
  assert.equal(s.fake.requests.length, 0);
  assert.equal(s.opened.length, 2);
});

test("logout and shutdown retire the callback, including after a new attempt starts", async (t) => {
  const s = await setup(t);
  await s.call("start");
  const first = s.opened[0];
  assert.ok(first);
  await s.call("logout");
  assert.ok(first.signal.aborted);
  assert.deepEqual(await s.call("status"), { state: "signed_out" });
  await s.call("start");
  await first.finish(new URL(await s.fake.authorize(first.url.href)));
  assert.deepEqual(await s.call("status"), { state: "pending" });
  s.stop();
  assert.ok(s.opened.at(-1)?.signal.aborted);
  await s.finish();
  await assert.rejects(s.call("start"), { code: "unavailable" });
  assert.equal(s.fake.requests.length, 0);
  assert.equal(s.opened.length, 2);
});

test("an identity alone cannot run inference and only explicit consent can restore access", async (t) => {
  const s = await setup(t);
  const granted = s.fake.options.scope;
  s.fake.options.scope = "openid profile";
  await s.call("start");
  await s.finish();
  assert.deepEqual(await s.call("status"), { state: "ineligible" });
  await assert.rejects(s.actor.call("session", "models", {}, "executor"), { code: "ineligible" });
  s.fake.options.scope = granted;
  await s.call("start");
  assert.ok(s.opened.at(-1)?.url.searchParams.get("prompt") === "consent");
  await s.finish();
  assert.equal(s.fake.clients.size, 1);
  assert.deepEqual(await s.call("status"), { state: "signed_in" });
});

test("cancelling renewed consent permits immediate retry on the same registered account", async (t) => {
  const s = await setup(t);
  const full = s.fake.options.scope;
  s.fake.options.scope = "openid profile";
  await s.call("start");
  await s.finish();
  await s.call("start");
  await s.call("logout");
  assert.ok(s.opened.at(-1)?.signal.aborted);
  assert.deepEqual(await s.call("status"), { state: "signed_out" });
  await s.call("start");
  assert.ok(s.opened.at(-1)?.url.searchParams.get("prompt") === "consent");
  s.fake.options.scope = full;
  s.fake.options.subject = "another-user";
  await s.finish();
  assert.deepEqual(await s.call("status"), { state: "failed" });
  s.fake.options.subject = "user-1";
  await s.call("start");
  await s.finish();
  assert.equal(s.fake.clients.size, 1);
  assert.deepEqual(await s.call("status"), { state: "signed_in" });
});
