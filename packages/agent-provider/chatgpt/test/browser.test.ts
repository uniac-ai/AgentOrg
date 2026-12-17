import assert from "node:assert/strict";
import { request } from "node:http";
import test from "node:test";
import { browserWith } from "../src/browser.ts";
import { AUTHORIZE } from "../src/oauth.ts";

const mac = { skip: process.platform !== "darwin" };
function fixture(redirect: URL, state = crypto.randomUUID()) {
  const inert = new URL(AUTHORIZE);
  inert.searchParams.set("state", state);
  inert.searchParams.set("redirect_uri", redirect.href);
  return inert;
}

function visit(redirect: URL, target: string, method = "GET", host = redirect.host) {
  assert.ok(
    redirect.hostname === "127.0.0.1" && Number(redirect.port) > 0 && redirect.port !== "7731",
  );
  return new Promise<{ code?: number; location?: string; body: string }>((resolve, reject) => {
    const req = request(
      {
        hostname: redirect.hostname,
        port: Number(redirect.port),
        method,
        path: target,
        headers: { host },
        signal: AbortSignal.timeout(2000),
        agent: false,
      },
      (response) => {
        let body = "";
        response.setEncoding("utf8");
        response.on("data", (part) => {
          body += part;
        });
        response.once("end", () =>
          resolve({ code: response.statusCode, location: response.headers.location, body }),
        );
        response.once("error", reject);
      },
    );
    req.once("error", reject);
    req.end();
  });
}

test(
  "the browser receives a bound loopback callback and only the matching return consumes it",
  mac,
  async (t) => {
    const controller = new AbortController();
    t.after(() => controller.abort());
    const state = crypto.randomUUID();
    let redirected: URL | undefined;
    let opened = 0;
    let completed = 0;
    const browser = browserWith(async (address, signal) => {
      const url = new URL(address);
      assert.ok(url.origin + url.pathname === AUTHORIZE && url.searchParams.get("state") === state);
      assert.equal(signal, controller.signal);
      opened++;
      return true;
    });
    await browser(
      async (redirect) => {
        redirected = redirect;
        return fixture(redirect, state);
      },
      async (callback) => {
        assert.ok(callback.searchParams.get("state") === state);
        completed++;
      },
      controller.signal,
    );
    const back = redirected;
    assert.ok(back && opened === 1);
    const target = `${back.pathname}?${new URLSearchParams({ state, code: "fixture" })}`;
    assert.equal((await visit(back, target, "POST")).code, 400);
    assert.equal((await visit(back, target, "GET", "invalid.invalid")).code, 400);
    for (const path of [
      target.replace(state, "other"),
      "/other",
      `${target}&state=${state}`,
      `${target}&error=denied`,
    ]) {
      assert.equal((await visit(back, path)).code, 404);
    }
    assert.equal(completed, 0);
    const reply = await visit(back, target);
    assert.ok(reply.code === 303 && reply.location === "/" && !reply.body);
    assert.equal((await visit(back, target)).code, 404);
    const landing = await visit(back, "/");
    assert.ok(landing.code === 200 && landing.body === "Return to AgentOrg to continue.");
    assert.equal(completed, 1);
  },
);

test(
  "cancelling the browser handoff closes a waiting listener without completing",
  mac,
  async () => {
    const controller = new AbortController();
    let opened = false;
    const browser = browserWith(async () => {
      opened = true;
      return true;
    });
    try {
      await browser(
        async (redirect) => fixture(redirect),
        async () => assert.fail(),
        controller.signal,
      );
      assert.equal(opened, true);
    } finally {
      controller.abort();
    }
  },
);

test(
  "an unexpected destination never reaches the host and a declined launch is a failure",
  mac,
  async () => {
    let opened = 0;
    const launch = browserWith(async () => {
      opened++;
      return false;
    });
    for (const valid of [false, true]) {
      const controller = new AbortController();
      try {
        await assert.rejects(
          launch(
            async (redirect) => (valid ? fixture(redirect) : new URL("about:blank")),
            async () => assert.fail(),
            controller.signal,
          ),
        );
      } finally {
        controller.abort();
      }
      assert.equal(opened, valid ? 1 : 0);
    }
  },
);
