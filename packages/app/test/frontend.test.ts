import assert from "node:assert/strict";
import test from "node:test";
import { browserHandoff, pageRoute } from "../src/frontend.ts";

const host = "127.0.0.1:41001";
const origin = `http://${host}`;

test("only same-origin page operations reach the configured gateway", () => {
  for (const path of ["/", "/app.js", "/signin", "/signin.js"])
    assert.equal(pageRoute(origin, { host }, "GET", path), path);
  assert.equal(pageRoute(origin, { host, origin }, "POST", "/api/session"), "/api/session");
  for (const path of ["/api", "/live?agent=a&instance=i&surface=s&mode=watch"]) {
    assert.equal(pageRoute(origin, { host, origin }, "WS", path), path);
    assert.equal(pageRoute(origin, { host }, "WS", path), undefined);
  }
  for (const headers of [
    { host: "other.invalid", origin },
    { host, origin: "https://other.invalid" },
    { host, origin, authorization: "unexpected" },
  ]) {
    assert.equal(pageRoute(origin, headers, "POST", "/api/session"), undefined);
    assert.equal(pageRoute(origin, headers, "WS", "/api"), undefined);
  }
  assert.equal(pageRoute(origin, { host }, "POST", "/api/session"), undefined);
});

test("the page cannot reach the owner or provider control plane", () => {
  for (const path of [
    "/provider/enroll",
    "/provider/hub",
    "/provider/open",
    "/api/code",
    "/api?extra=1",
    "/live?unexpected=1",
    "//other.invalid/api",
    "/../index.html",
    "/signin#anything",
    "/oauth/chatgpt",
    "/application.json",
  ])
    for (const method of ["GET", "POST", "WS"])
      assert.equal(pageRoute(origin, { host, origin }, method, path), undefined);
});

test("a browser bootstrap is local, single use and short lived", () => {
  let now = 0;
  const handoff = browserHandoff(() => now);
  const local = handoff.issue("remote");
  assert.notEqual(local, "remote");
  assert.equal(handoff.redeem("other"), undefined);
  assert.equal(handoff.redeem(local), "remote");
  assert.equal(handoff.redeem(local), undefined);
  const late = handoff.issue("late");
  now += 60001;
  assert.equal(handoff.redeem(late), undefined);
  const replaced = handoff.issue("first");
  const current = handoff.issue("second");
  assert.equal(handoff.redeem(replaced), undefined);
  handoff.clear();
  assert.equal(handoff.redeem(current), undefined);
});
