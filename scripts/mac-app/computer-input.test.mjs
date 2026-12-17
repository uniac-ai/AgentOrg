// Disposable, inert packages. The production pin and installed packages are never written.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";

const sha = (bytes) => createHash("sha256").update(bytes).digest("hex");
const service = "@agentorg/computer";
const connector = "@agentorg/computer-sdk";
const sdk = `${connector}/node_modules/@agentorg/sdk`;
const playwright = "playwright-core";
const marker = { revision: "0.0.42-desktop.1", openapi: "0.0.42" };

function put(path, value = "inert") {
  fs.mkdirSync(dirname(path), { recursive: true });
  fs.writeFileSync(path, typeof value === "string" ? value : `${JSON.stringify(value)}\n`);
  return path;
}

async function fixture(t, change) {
  const dir = fs.mkdtempSync(join(fs.realpathSync(tmpdir()), "private pair "));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const build = join(dir, "scripts/mac-app");
  fs.mkdirSync(build, { recursive: true });
  for (const file of ["computer-input.mjs", "computer-inventory.mjs"])
    fs.copyFileSync(join(import.meta.dirname, file), join(build, file));
  const source = join(import.meta.dirname, "../..");
  fs.copyFileSync(join(source, "package-lock.json"), join(dir, "package-lock.json"));
  const installed = join(dir, "packages/app/node_modules");
  const packs = join(dir, "packs");
  const manifest = put(join(packs, "desktop.json"), marker);
  const reference = join(dir, "reference");
  const archives = {};
  for (const name of [service, connector]) {
    const base = join(dir, "build", name);
    const pkg = join(base, "package");
    const original = join(source, "packages/app/node_modules", name, "package.json");
    put(join(pkg, "package.json"), JSON.parse(fs.readFileSync(original)));
    const files =
      name === service
        ? ["dist/agentcomputer.js"]
        : [
            "dist/connector/desktop.js",
            "dist/types/connector/desktop.d.ts",
            "dist/skills/shipped.json",
          ];
    for (const file of [
      "LICENSE",
      "NOTICE",
      "dist/THIRD_PARTY_LICENSES.txt",
      "dist/sdk.js",
      ...files,
    ])
      put(join(pkg, file));
    if (name === service && change === "link") fs.symlinkSync("LICENSE", join(pkg, "alias"));
    if (name === connector && change === "mixed") put(join(pkg, "dist/sdk.js"), "other");
    fs.cpSync(pkg, join(reference, name), { recursive: true });
    const bytes = execFileSync("/usr/bin/tar", ["-czf", "-", "package"], {
      cwd: base,
      env: { COPYFILE_DISABLE: "1", PATH: "/usr/bin:/bin", LC_ALL: "C" },
    });
    archives[name] = sha(bytes);
    fs.writeFileSync(
      join(packs, `${name.slice(1).replace("/", "-")}-${marker.revision}.tgz`),
      bytes,
    );
  }
  for (const name of [sdk, playwright]) {
    const dep = join(source, "packages/app/node_modules", name);
    for (const dest of [reference, installed])
      fs.cpSync(dep, join(dest, name), { recursive: true });
  }
  // Compute independent reference digests over the desired paths, before preparing the input.
  const packages = {};
  const rows = [];
  for (const tree of [service, connector, playwright]) {
    const files = [];
    const names = fs
      .readdirSync(join(reference, tree), { recursive: true })
      .map((p) => join(tree, p));
    for (const name of [tree, ...names].sort()) {
      const file = join(reference, name);
      const folder = fs.lstatSync(file).isDirectory();
      const line = `${folder ? "D" : sha(fs.readFileSync(file))}  ${name}\n`;
      rows.push(line);
      if (!folder) files.push(line);
    }
    packages[tree] = sha(files.join(""));
  }
  const pin = put(join(build, "computer-input.json"), {
    ...marker,
    source: {
      commit: "1".repeat(40),
      tree: "2".repeat(40),
      sha256: "3".repeat(64),
      lock: "4".repeat(64),
      node: "24.22.3",
      npm: "11.0.0",
    },
    archives,
    packages,
    inventory: sha(rows.sort().join("")),
  });
  const api = await import(pathToFileURL(join(build, "computer-input.mjs")));
  const out = join(dir, "prepared");
  return {
    dir,
    out,
    manifest,
    packs,
    pin,
    installed,
    check: () => api.verifyComputerInput(out),
    prepare: () => api.prepareComputerInput(packs, out),
  };
}

test("a private pair keeps the marker and complete immutable nested dependencies", async (t) => {
  const { out, manifest, prepare, check } = await fixture(t);
  prepare();
  const modules = join(out, "node_modules");
  assert.deepEqual(check(), { modules, manifest: join(out, "desktop.json") });
  assert.deepEqual(fs.readFileSync(join(out, "desktop.json")), fs.readFileSync(manifest));
  fs.appendFileSync(join(out, "desktop.json"), "\n");
  assert.throws(check, /desktop revision/);
  fs.copyFileSync(manifest, join(out, "desktop.json"));
  assert.throws(prepare);
  check();
  const target = join(modules, sdk, "dist/node_modules/@agentorg/sdk/dist/src/client.js");
  const extra = put(join(modules, playwright, "extra.js"));
  assert.throws(check);
  fs.unlinkSync(extra);
  fs.chmodSync(target, 0o755);
  assert.throws(check);
  fs.chmodSync(target, 0o644);
  check();
  put(target, "mixed");
  assert.throws(check);
});

test("the preparation never falls back after drift or missing evidence", async (t) => {
  const { dir, out, packs, pin, installed, prepare, manifest } = await fixture(t);
  const reject = () => {
    assert.throws(prepare);
    assert(!fs.existsSync(out));
    assert(!fs.readdirSync(dir).some((name) => name.startsWith(".desktop-input-")));
  };
  const extra = put(join(packs, "unexpected.tgz"));
  reject();
  fs.unlinkSync(extra);
  put(manifest, { ...marker, openapi: "0.0.43" });
  reject();
  put(manifest, marker);
  const archive = join(packs, `agentorg-computer-${marker.revision}.tgz`);
  const saved = fs.readFileSync(archive);
  fs.appendFileSync(archive, "tamper");
  reject();
  fs.writeFileSync(archive, saved);
  const alias = join(installed, playwright, "alias");
  fs.symlinkSync("LICENSE", alias);
  reject();
  fs.unlinkSync(alias);
  const unexpected = put(join(installed, playwright, "support.js"));
  reject();
  fs.unlinkSync(unexpected);
  fs.unlinkSync(pin);
  reject();
});

for (const change of ["link", "mixed"])
  test(`even a pinned pack rejects ${change}`, async (t) => {
    const { out, prepare } = await fixture(t, change);
    assert.throws(prepare, change === "link" ? /archive member/ : /shared SDK/);
    assert(!fs.existsSync(out));
  });
