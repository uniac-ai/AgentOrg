import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { describeInterface } from "@agentorg/sdk";
import { Ajv2020 } from "ajv/dist/2020.js";
import { z } from "zod";
import { ProviderLoginState, providerLogin } from "../src/index.ts";

const { methods, events } = providerLogin;

test("provider login separates cancellation from logout and keeps browser data private", () => {
  assert.deepEqual(Object.keys(methods).sort(), ["cancel", "logout", "start", "status"]);
  const attempt = randomUUID();
  for (const { input } of [methods.start, methods.status, methods.logout]) {
    assert.deepEqual(input.parse({}), {});
    assert.equal(input.safeParse({ attempt }).success, false);
    assert.equal(input.safeParse({ redirectUri: true }).success, false);
  }
  for (const schema of [methods.start.output, methods.cancel.input]) {
    assert.equal(schema.safeParse({}).success, false);
    assert.equal(schema.safeParse({ attempt, authorizeUrl: true }).success, false);
  }
  assert.deepEqual(methods.cancel.output.parse({}), {});
  assert.equal(methods.cancel.output.safeParse({ revoked: true }).success, false);
  assert.deepEqual(methods.logout.output.parse({ revoked: false }), { revoked: false });
  assert.equal(methods.logout.output.safeParse({ revoked: true, detail: "" }).success, false);
});

test("only pending status carries the attempt, and changed events never do", () => {
  const attempt = randomUUID();
  const status = methods.status.output;
  const changed = events.changed.payload;
  for (const state of ProviderLoginState.options) {
    assert.equal(status.safeParse({ state }).success, state !== "pending");
    assert.equal(status.safeParse({ state, attempt }).success, state === "pending");
    assert.equal(changed.safeParse({ state }).success, true);
    assert.equal(changed.safeParse({ state, attempt }).success, false);
  }
  for (const schema of [status, changed]) {
    assert.equal(schema.safeParse({ state: "unsupported" }).success, false);
    assert.equal(schema.safeParse({ state: "signed_in", account: {} }).success, false);
  }
  assert.equal(status.safeParse({ state: "pending", attempt, account: {} }).success, false);
});

test("provider attempts require UUIDv4 in both the SDK and the strict Hub schema", () => {
  const ajv = new Ajv2020({ strict: true, addUsedSchema: false });
  const wire = describeInterface(providerLogin).methods;
  assert.ok(wire.start && wire.status && wire.cancel);
  const start = ajv.compile(wire.start.output);
  const status = ajv.compile(wire.status.output);
  const cancel = ajv.compile(wire.cancel.input);
  const id = randomUUID();
  const wrongVersion = `${id.slice(0, 14)}7${id.slice(15)}`;
  const wrongVariant = `${id.slice(0, 19)}0${id.slice(20)}`;
  for (const attempt of [id, id.toUpperCase(), wrongVersion, wrongVariant, "", null, 4]) {
    const valid = z.uuidv4().safeParse(attempt).success;
    const pending = { state: "pending", attempt };
    assert.equal(methods.start.output.safeParse({ attempt }).success, valid);
    assert.equal(methods.status.output.safeParse(pending).success, valid);
    assert.equal(methods.cancel.input.safeParse({ attempt }).success, valid);
    assert.equal(start({ attempt }), valid);
    assert.equal(status(pending), valid);
    assert.equal(cancel({ attempt }), valid);
  }
});
