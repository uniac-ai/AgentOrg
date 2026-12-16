// Prepare only reviewed desktop packs. Never install, resolve or execute their contents.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  checkedMarker,
  connector,
  data,
  exact,
  playwright,
  sdk,
  service,
  sha,
  verifyComputerPayload,
} from "./computer-inventory.mjs";

function input() {
  const pin = JSON.parse(data(join(import.meta.dirname, "computer-input.json")));
  assert.match(pin.revision, /^\d+\.\d+\.\d+-desktop\.[1-9]\d*$/);
  assert.match(pin.openapi, /^\d+\.\d+\.\d+$/);
  const { commit, tree, lock, sha256, node, npm } = pin.source;
  for (const id of [commit, tree]) assert.match(id, /^[a-f0-9]{40}$/);
  for (const sum of [lock, sha256, pin.archives[service], pin.archives[connector], pin.inventory])
    assert.match(sum, /^[a-f0-9]{64}$/);
  assert.match(node, /^24\.\d+\.\d+$/);
  assert.match(npm, /^\d+\.\d+\.\d+$/);
  return pin;
}

// Check both the exact marker and the inventory again after ZIP extraction.
export function verifyBundledComputer(root) {
  return verifyComputerPayload(resolve(root), input());
}

export function verifyComputerInput(directory) {
  const root = resolve(directory);
  exact(root, ["desktop.json", "node_modules"]);
  exact(join(root, "node_modules"), ["@agentorg", playwright]);
  exact(join(root, "node_modules/@agentorg"), ["computer", "computer-sdk"]);
  return verifyBundledComputer(root);
}

function unpack(archive, expected, cwd) {
  const raw = data(archive);
  assert.equal(sha(raw), expected, "Unreviewed desktop archive");
  function tar(flags) {
    const result = spawnSync("/usr/bin/tar", [flags, "-"], {
      cwd,
      input: raw,
      env: { PATH: "/usr/bin:/bin", COPYFILE_DISABLE: "1", LC_ALL: "C" },
    });
    assert(
      !result.error && result.status === 0 && !result.stderr.length,
      "Invalid desktop archive",
    );
    return result.stdout.toString();
  }
  // Check the same immutable bytes that will be unpacked. Only ordinary npm
  // members under package/ are permitted, with no links or bundled installs.
  const names = tar("-tzf").trimEnd().split("\n");
  const listing = tar("-tvzf").trimEnd().split("\n");
  const seen = new Set();
  assert.equal(names.length, listing.length);
  for (const [index, name] of names.entries()) {
    const key = name.replace(/\/$/, "").toLowerCase();
    assert(
      /^[d-]/.test(listing[index]) &&
        /^package(?:\/[A-Za-z0-9_@-][A-Za-z0-9._@-]*)*\/?$/.test(name) &&
        !key.split("/").includes("node_modules") &&
        !seen.has(key),
      "Unexpected desktop archive member",
    );
    seen.add(key);
  }
  tar("-xzf");
}

function copyData(from, to) {
  const stat = fs.lstatSync(from);
  if (!stat.isDirectory()) {
    fs.writeFileSync(to, data(from), { flag: "wx", mode: 0o644 });
    return;
  }
  fs.mkdirSync(to, { recursive: true, mode: 0o700 });
  for (const name of fs.readdirSync(from)) copyData(join(from, name), join(to, name));
}

export function prepareComputerInput(packs, destination) {
  const pin = input();
  const folder = resolve(packs);
  const out = resolve(destination);
  const pair = [service, connector];
  const filename = (name) => `${name.slice(1).replace("/", "-")}-${pin.revision}.tgz`;
  exact(folder, ["desktop.json", ...pair.map(filename)]);
  const marker = checkedMarker(join(folder, "desktop.json"), pin);
  const parent = dirname(out);
  assert.equal(fs.realpathSync(parent), parent);
  assert(!fs.lstatSync(out, { throwIfNoEntry: false }), "Expected a new input directory");
  const scratch = fs.mkdtempSync(join(parent, ".desktop-input-"));
  const prepared = join(scratch, "prepared");
  const modules = join(prepared, "node_modules");
  try {
    for (const name of pair) {
      const work = fs.mkdtempSync(join(scratch, "pack-"));
      unpack(join(folder, filename(name)), pin.archives[name], work);
      copyData(join(work, "package"), join(modules, name));
    }
    for (const name of [sdk, playwright]) {
      const source = join(import.meta.dirname, "../../packages/app/node_modules", name);
      assert.equal(fs.realpathSync(source), source);
      copyData(source, join(modules, name));
    }
    fs.writeFileSync(join(prepared, "desktop.json"), marker, { flag: "wx" });
    verifyComputerInput(prepared);
    assert(
      !fs.lstatSync(out, { throwIfNoEntry: false }),
      "Desktop input appeared during preparation",
    );
    fs.renameSync(prepared, out);
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  assert.equal(process.argv.length, 4, "Expected the private pack directory and a new input path");
  prepareComputerInput(process.argv[2], process.argv[3]);
}
