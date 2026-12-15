import assert from "node:assert/strict";
import test from "node:test";
import * as api from "../src/index.ts";

test("provider login exposes only state and revocation, with no browser data", () => {
  const { methods, events } = api.providerLogin;
  assert.deepEqual(Object.keys(methods).sort(), ["logout", "start", "status"]);
  for (const { input } of Object.values(methods)) {
    assert.deepEqual(input.parse({}), {});
    assert.equal(input.safeParse({ redirectUri: true }).success, false);
  }
  for (const schema of [methods.status.output, events.changed.payload]) {
    for (const state of ["signed_out", "pending", "signed_in", "ineligible", "failed"]) {
      assert.deepEqual(schema.parse({ state }), { state });
    }
    assert.equal(schema.safeParse({ state: "unsupported" }).success, false);
    assert.equal(schema.safeParse({ state: "signed_in", account: {} }).success, false);
  }
  assert.deepEqual(methods.start.output.parse({}), {});
  assert.equal(methods.start.output.safeParse({ authorizeUrl: true }).success, false);
  assert.deepEqual(methods.logout.output.parse({ revoked: false }), { revoked: false });
  assert.equal(methods.logout.output.safeParse({ revoked: true, detail: "" }).success, false);
});
