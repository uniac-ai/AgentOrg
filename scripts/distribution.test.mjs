import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { EventEmitter } from "node:events";
import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";
import * as staging from "./distribution.mjs";

const { copyVendor, dependencies } = staging;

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
    for (const name of ["@agentorg/computer", "@agentorg/computer-sdk", "playwright-core"])
      assert.equal(
        packages.get(name),
        role === "desktop" ? `packages/app/node_modules/${name}` : undefined,
      );
    for (const name of [
      "@agentorg/mac-install",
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
  for (const path of [
    "@agentorg/computer",
    "@agentorg/computer-sdk",
    "@agentorg/computer-sdk/node_modules/@agentorg/sdk",
    "playwright-core",
  ]) {
    const packages = { ...lock.packages, [`packages/app/node_modules/${path}`]: { version: "1" } };
    assert.throws(() => dependencies("desktop", packages));
  }
  assert.throws(() => dependencies("all", lock.packages));
});

test("desktop vendor copies keep the bundled SDK and notices as data without following links", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "vendor-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const source = join(dir, "input");
  const output = join(dir, "staged");
  const nested = "node_modules/@agentorg/sdk/dist/node_modules/@agentorg/wire";
  mkdirSync(join(source, nested), { recursive: true });
  for (const file of ["NOTICE", join(nested, "index.js")])
    writeFileSync(join(source, file), file, { mode: 0o755 });
  copyVendor(source, output);
  for (const file of ["NOTICE", join(nested, "index.js")]) {
    assert.equal(readFileSync(join(output, file), "utf8"), file);
    assert.equal(lstatSync(join(output, file)).mode & 0o777, 0o644);
    assert(lstatSync(join(source, file)).mode & 0o100);
  }
  assert.throws(() => copyVendor(source, output), { code: "EEXIST" });
  symlinkSync("NOTICE", join(source, "alias"));
  assert.throws(() => copyVendor(source, join(dir, "linked")), /vendor/);
});

test("the desktop copies only the three verified trees and their exact private marker", (t) => {
  const root = mkdtempSync(join(tmpdir(), "desktop package "));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const modules = join(root, "input/node_modules");
  const manifest = join(root, "input/desktop.json");
  const output = join(root, "output");
  const names = ["@agentorg/computer", "@agentorg/computer-sdk", "playwright-core"];
  const nested = "@agentorg/computer-sdk/node_modules/@agentorg/sdk";
  for (const name of [...names, nested]) {
    const folder = join(modules, name);
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, "NOTICE"), name);
  }
  writeFileSync(manifest, "fixture marker\n");
  staging.copyComputer({ modules, manifest }, output);
  assert.equal(readFileSync(join(output, "desktop.json"), "utf8"), "fixture marker\n");
  for (const name of [...names, nested])
    assert.equal(readFileSync(join(output, "node_modules", name, "NOTICE"), "utf8"), name);
  rmSync(join(modules, names[0]), { recursive: true });
  assert.throws(() => staging.copyComputer({ modules, manifest }, join(root, "missing")));
});
