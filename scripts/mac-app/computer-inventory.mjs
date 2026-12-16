// Desktop-only, independent of the distribution writer. No vendor code is loaded.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import { join } from "node:path";

export const service = "@agentorg/computer";
export const connector = "@agentorg/computer-sdk";
export const sdk = `${connector}/node_modules/@agentorg/sdk`;
export const playwright = "playwright-core";
export const sha = (bytes) => createHash("sha256").update(bytes).digest("hex");

export function data(path) {
  const stat = fs.lstatSync(path);
  assert(
    stat.isFile() && stat.nlink === 1 && stat.size <= 32 << 20,
    "Expected a physical input file",
  );
  return fs.readFileSync(path);
}

export function exact(folder, entries) {
  assert.equal(fs.realpathSync(folder), folder);
  assert.deepEqual(fs.readdirSync(folder).sort(), entries.sort(), "Unexpected desktop input");
}

export function checkedMarker(path, { revision, openapi }) {
  const bytes = data(path);
  assert(
    bytes.equals(Buffer.from(`${JSON.stringify({ revision, openapi })}\n`)),
    "Wrong desktop revision",
  );
  return bytes;
}

// Site hashes files in full path order within each tree. The combined digest
// also binds every directory, including the roots, in byte-sorted record order.
function inventory(modules) {
  const packages = {};
  const rows = [];
  for (const tree of [service, connector, playwright]) {
    const files = new Map();
    function visit(name) {
      const path = join(modules, name);
      const stat = fs.lstatSync(path);
      if (stat.isDirectory()) {
        rows.push(`D  ${name}\n`);
        const entries = fs.readdirSync(path);
        assert(entries.length > 0, "Empty desktop package directory");
        for (const entry of entries) {
          assert(/^[A-Za-z0-9_@-][A-Za-z0-9._@-]*$/.test(entry));
          visit(join(name, entry));
        }
      } else {
        assert([0o600, 0o644].includes(stat.mode & 0o7777), "Expected data-only desktop package");
        const row = `${sha(data(path))}  ${name}\n`;
        files.set(name, row);
        rows.push(row);
      }
    }
    visit(tree);
    packages[tree] = sha(
      [...files.keys()]
        .sort()
        .map((key) => files.get(key))
        .join(""),
    );
  }
  return { packages, inventory: sha(rows.sort().join("")) };
}

// Use the same immutable digests for NEW_INPUT and for the relocated, signed app.
// Its remaining root packages are checked separately by the app verifier.
export function verifyComputerPayload(root, pin) {
  const modules = join(root, "node_modules");
  const manifest = join(root, "desktop.json");
  for (const dir of [root, modules, join(modules, "@agentorg")])
    assert.equal(fs.realpathSync(dir), dir);
  checkedMarker(manifest, pin);
  assert.deepEqual(
    inventory(modules),
    { packages: pin.packages, inventory: pin.inventory },
    "Unreviewed desktop package inventory",
  );
  const read = (name, file) => data(join(modules, name, file));
  const lock = JSON.parse(data(join(import.meta.dirname, "../../package-lock.json"))).packages;
  for (const name of [service, connector, sdk, playwright]) {
    const pkg = JSON.parse(read(name, "package.json"));
    const spec = lock[`packages/app/node_modules/${name}`];
    assert.equal(pkg.name, name.split("/node_modules/").at(-1));
    assert.equal(pkg.version, spec.version);
    assert.deepEqual(pkg.dependencies, spec.dependencies);
    if (name === connector) assert.deepEqual(Object.keys(pkg.exports).sort(), [".", "./connector"]);
    if (name === service) assert.equal(pkg.bin.agentcomputer, "dist/agentcomputer.js");
    const files = ["LICENSE"];
    if (name !== sdk) files.push("NOTICE");
    if (name === service || name === connector)
      files.push("dist/THIRD_PARTY_LICENSES.txt", "dist/sdk.js");
    if (name === service) files.push("dist/agentcomputer.js");
    if (name === playwright) files.push("ThirdPartyNotices.txt", "lib/webp_codec.LICENSE");
    if (name === connector)
      files.push(
        "dist/connector/desktop.js",
        "dist/types/connector/desktop.d.ts",
        "dist/skills/shipped.json",
      );
    for (const file of files) assert(read(name, file).length, "Empty desktop input");
  }
  assert(
    read(service, "dist/sdk.js").equals(read(connector, "dist/sdk.js")),
    "Mismatched shared SDK",
  );
  return { modules, manifest };
}
