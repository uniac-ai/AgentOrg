import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { PassThrough } from "node:stream";
import test from "node:test";
import { dependencies } from "./distribution.mjs";

const lock = JSON.parse(readFileSync(new URL("../package-lock.json", import.meta.url), "utf8"));

test("the Mac browser accepts a private pipe and reports actual system acceptance", {
  skip: process.platform !== "darwin",
}, async (t) => {
  const launches = [];
  let status = 1;
  const mock = t.mock.method(childProcess, "spawn", (program, args, options) => {
    const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), unref() {} });
    const input = [];
    child.stdin.on("data", (part) => input.push(part));
    launches.push({ program, args, options, input });
    queueMicrotask(() => {
      child.emit("spawn");
      child.emit("close", status);
    });
    return child;
  });
  syncBuiltinESMExports();
  t.after(() => {
    mock.mock.restore();
    syncBuiltinESMExports();
  });
  const { openBrowser } = await import("@agentorg/person-cli");
  const value = "inert-input-for-fixture";
  assert.equal(await openBrowser(value), false);
  status = 0;
  assert.equal(await openBrowser(value), true);
  assert.equal(await openBrowser(value, AbortSignal.abort()), false);
  assert.equal(launches.length, 2);
  for (const { program, args, options, input } of launches) {
    assert.equal(program, "/usr/bin/osascript");
    assert.equal(JSON.stringify([args, options.env]).includes(value), false);
    assert.equal(Buffer.concat(input).toString(), value);
  }
});

test("the desktop and detached roles have separate production closures", () => {
  for (const role of ["desktop", "provider", "frontend", "coordinator"]) {
    const packages = dependencies(role, lock.packages);
    assert.ok(packages.has("zod"));
    assert.equal(packages.has("@agentorg/agent-provider"), ["desktop", "provider"].includes(role));
    assert.equal(packages.has("chatgpt"), ["desktop", "provider"].includes(role));
    assert.equal(packages.has("@agentorg/coordinator"), ["desktop", "coordinator"].includes(role));
    assert.equal(packages.has("@agentorg/person-cli"), role !== "provider");
    for (const name of [
      "@agentorg/computer",
      "@agentorg/mac-install",
      "@agentorg/computer-sdk",
      "@agentorg/cli",
      "@agentorg/shell",
      "@playwright/test",
      "typescript",
    ])
      assert.ok(!packages.has(name));
  }
});

test("a missing or shadowed runtime is a packaging failure", () => {
  assert.throws(() => dependencies("provider", {}));
  const duplicate = "packages/agent-provider/start/node_modules/@agentorg/sdk";
  assert.throws(() => dependencies("desktop", { ...lock.packages, [duplicate]: { version: "1" } }));
  assert.throws(() => dependencies("all", lock.packages));
});
