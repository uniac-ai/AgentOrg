import assert from "node:assert/strict";
import test from "node:test";
import { llmSession, PERSON, providerLogin } from "@agentorg/interfaces";
import { defineActor } from "@agentorg/sdk";
import { createTestContext } from "@agentorg/sdk/testing";
import { z } from "zod";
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
  type Point = "exchange" | "write" | "saved";
  let pause: ((point: Point) => Promise<void> | undefined) | undefined;
  function hold(point: Point) {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const reached = new Promise<void>((resolve) => {
      pause = (at) => {
        if (point !== at) return;
        pause = undefined;
        resolve();
        return gate;
      };
    });
    return { reached, release };
  }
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
          async fetch(request) {
            const response = await fake.handle(request);
            if (request.method === "POST") await pause?.("exchange");
            return response;
          },
          log: ctx.log,
          store: {
            get: async ({ key }) => ({ value: values.get(key) as never }),
            set: async ({ key, value }) => {
              if (key === "credential") await pause?.("write");
              values.set(key, value);
              if (key === "credential") await pause?.("saved");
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
  const attempts = new Set<string>();
  async function start() {
    const reply = (await call("start")) as { attempt: string };
    assert.deepEqual(Object.keys(reply), ["attempt"]);
    assert.ok(z.uuidv4().safeParse(reply.attempt).success && !attempts.has(reply.attempt));
    attempts.add(reply.attempt);
    return reply.attempt;
  }
  async function status(state: string, attempt?: string) {
    const result = (await call("status")) as { state: string; attempt?: string };
    assert.equal(result.state, state);
    assert.ok(result.attempt === attempt);
    assert.deepEqual(Object.keys(result).sort(), attempt ? ["attempt", "state"] : ["state"]);
  }
  t.after(() => {
    session.stop();
    const visible = JSON.stringify(outside);
    const privateState = JSON.stringify([
      actor.emitted,
      actor.logs,
      ...values.values(),
      ...opened.map(({ url }) => url.href),
      fake.requests,
    ]);
    for (const id of attempts) assert.ok(!privateState.includes(id));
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
    start,
    status,
    hold,
    sameCredential: () => {
      const before = values.get("credential");
      return () => values.get("credential") === before;
    },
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
  await s.status("signed_out");
  for (const method of ["start", "status", "logout"])
    await assert.rejects(s.call(method, {}, "other"), { code: "forbidden" });
  await assert.rejects(s.call("start", { redirectUri: "elsewhere" }), { code: "invalid" });
  await assert.rejects(s.call("complete"), TypeError);
  assert.equal(s.fake.requests.length, 0);
  assert.equal(s.opened.length, 0);
  const attempt = await s.start();
  await s.status("pending", attempt);
  await assert.rejects(s.call("cancel", { attempt }, "other"), { code: "forbidden" });
  await assert.rejects(s.call("cancel"), { code: "invalid" });
  await assert.rejects(s.call("cancel", { attempt: "bad" }), { code: "invalid" });
  await assert.rejects(s.call("cancel", { attempt, extra: true }), { code: "invalid" });
  await assert.rejects(s.call("logout"), { code: "state" });
  await s.status("pending", attempt);
  await assert.rejects(s.call("start"), { code: "state" });
  assert.equal(s.opened.length, 1);
  await s.finish();
  await s.status("signed_in");
  assert.ok(s.opened[0]?.signal.aborted);
  assert.deepEqual(
    s.actor.emitted.map((event) => (event.payload as { state: string }).state),
    ["pending", "signed_in"],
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
  await s.status("signed_out");
  await assert.rejects(s.session("models", {}), { code: "not_signed_in" });
});

test("denial, expiry and a browser failure leave a retryable state without an automatic retry", async (t) => {
  const s = await setup(t);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  await s.start();
  await s.finish("deny");
  await s.status("failed");
  await s.start();
  t.mock.timers.tick(PENDING_FOR);
  assert.ok(s.opened.at(-1)?.signal.aborted);
  await s.finish();
  await s.status("failed");
  s.failOpen();
  await assert.rejects(s.call("start"), { code: "unavailable" });
  await s.status("failed");
  assert.equal(s.fake.requests.length, 0);
  assert.equal(s.opened.length, 2);
});

test("cancel retires only its own callback and shutdown stops the next one", async (t) => {
  const s = await setup(t);
  const attempt = await s.start();
  const first = s.opened[0];
  assert.ok(first);
  assert.deepEqual(await s.call("cancel", { attempt }), {});
  assert.ok(first.signal.aborted);
  await s.status("signed_out");
  const next = await s.start();
  await assert.rejects(s.call("cancel", { attempt }), { code: "state" });
  await first.finish(new URL(await s.fake.authorize(first.url.href)));
  await s.status("pending", next);
  assert.ok(!s.opened.at(-1)?.signal.aborted);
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
  await s.start();
  await s.finish();
  await s.status("ineligible");
  await assert.rejects(s.actor.call("session", "models", {}, "executor"), { code: "ineligible" });
  s.fake.options.scope = granted;
  await s.start();
  assert.ok(s.opened.at(-1)?.url.searchParams.get("prompt") === "consent");
  await s.finish();
  assert.equal(s.fake.clients.size, 1);
  await s.status("signed_in");
});

test("cancelling renewed consent permits immediate retry on the same registered account", async (t) => {
  const s = await setup(t);
  const full = s.fake.options.scope;
  s.fake.options.scope = "openid profile";
  await s.start();
  await s.finish();
  const attempt = await s.start();
  assert.deepEqual(await s.call("cancel", { attempt }), {});
  assert.ok(s.opened.at(-1)?.signal.aborted);
  await s.status("ineligible");
  await s.start();
  assert.ok(s.opened.at(-1)?.url.searchParams.get("prompt") === "consent");
  s.fake.options.scope = full;
  s.fake.options.subject = "another-user";
  await s.finish();
  await s.status("failed");
  s.fake.options.subject = "user-1";
  await s.start();
  await s.finish();
  assert.equal(s.fake.clients.size, 1);
  await s.status("signed_in");
});

test("logout cannot discard the previous account while renewed consent is pending", async (t) => {
  const s = await setup(t);
  await s.call("start");
  await s.finish();
  const unchanged = s.sameCredential();
  await s.call("start");
  await assert.rejects(s.call("logout"), { code: "state" });
  assert.ok(unchanged());
  assert.ok(!s.opened.at(-1)?.signal.aborted);
});

test("cancel during exchange preserves the old login and the next attempt", async (t) => {
  const s = await setup(t);
  await s.start();
  await s.finish();
  const unchanged = s.sameCredential();
  const attempt = await s.start();
  const blocked = s.hold("exchange");
  const completing = s.finish();
  await blocked.reached;
  assert.deepEqual(await s.call("cancel", { attempt }), {});
  await s.status("signed_in");
  const next = await s.start();
  blocked.release();
  await completing;
  assert.ok(unchanged());
  await s.status("pending", next);
  assert.deepEqual(await s.call("cancel", { attempt: next }), {});
  await s.status("signed_in");
  assert.ok(unchanged());
});

for (const point of ["write", "saved"] as const) {
  test("a verified login wins over late cancel at credential " + point, async (t) => {
    const s = await setup(t);
    const attempt = await s.start();
    const blocked = s.hold(point);
    const completing = s.finish();
    await blocked.reached;
    await assert.rejects(s.call("cancel", { attempt }), { code: "state" });
    await assert.rejects(s.call("logout"), { code: "state" });
    blocked.release();
    await completing;
    await s.status("signed_in");
    const unchanged = s.sameCredential();
    await assert.rejects(s.call("cancel", { attempt }), { code: "state" });
    assert.ok(unchanged());
    await s.status("signed_in");
    assert.equal(s.fake.liveRefreshTokens, 1);
  });
}

test("provider shutdown cuts off an exchange before it can replace the account", async (t) => {
  const s = await setup(t);
  await s.start();
  await s.finish();
  const unchanged = s.sameCredential();
  const attempt = await s.start();
  const blocked = s.hold("exchange");
  const completing = s.finish();
  await blocked.reached;
  const events = s.actor.emitted.length;
  s.stop();
  blocked.release();
  await completing;
  assert.ok(unchanged());
  assert.equal(s.actor.emitted.length, events);
  await assert.rejects(s.call("cancel", { attempt }), { code: "unavailable" });
});
