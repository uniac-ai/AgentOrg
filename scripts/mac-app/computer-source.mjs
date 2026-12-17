// Verify the upstream commit and copy only the reviewed files before npm ci.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import { dirname, join, resolve } from "node:path";
import { data, sha } from "./computer-inventory.mjs";

const pin = JSON.parse(data(join(import.meta.dirname, "computer-input.json")));
// Private rehearsal records carry additional evidence and cannot select a release build.
assert.deepEqual(Object.keys(pin).sort(), [
  "archives",
  "inventory",
  "openapi",
  "packages",
  "revision",
  "source",
]);
const { source, revision } = pin;
assert.deepEqual(Object.keys(source).sort(), ["commit", "lock", "node", "npm", "sha256", "tree"]);
assert.match(revision, /^\d+\.\d+\.\d+-desktop\.[1-9]\d*$/);
assert.equal(process.argv.length, 4);
const cwd = resolve(process.argv[2]);
const isolated = resolve(process.argv[3]);
assert.equal(fs.realpathSync(cwd), cwd);
assert.equal(fs.realpathSync(dirname(isolated)), dirname(isolated));
for (let dir = dirname(isolated); ; dir = dirname(dir)) {
  assert(!fs.lstatSync(join(dir, "node_modules"), { throwIfNoEntry: false }));
  assert(!fs.lstatSync(join(dir, "package.json"), { throwIfNoEntry: false }));
  if (dir === dirname(dir)) break;
}
fs.mkdirSync(isolated, { mode: 0o700 });
const run = (tool, ...args) =>
  execFileSync(tool, args, { cwd, encoding: "utf8", maxBuffer: 8 << 20 });
const git = (...args) => run("/usr/bin/git", "--no-optional-locks", ...args);
assert.equal(process.versions.node, source.node);
assert.equal(run("npm", "--version").trim(), source.npm);
assert.deepEqual(git("rev-parse", "HEAD", "HEAD^{tree}").trim().split("\n"), [
  source.commit,
  source.tree,
]);
assert.equal(git("ls-files", "--others", "-z"), "");
assert.equal(sha(data(join(cwd, "package-lock.json"))), source.lock);
const rows = [];
for (const entry of git("ls-tree", "--full-tree", "-rz", "HEAD").split("\0").filter(Boolean)) {
  const [, mode, id, path] = /^(100644|100755) blob ([0-9a-f]{40})\t([^\t\r\n]+)$/.exec(entry);
  assert(
    !path.includes("\\") && path.split("/").every((part) => part && part !== "." && part !== ".."),
  );
  const file = join(cwd, path);
  assert.equal(fs.realpathSync(file), file);
  const stat = fs.lstatSync(file);
  assert(stat.isFile() && stat.nlink === 1);
  assert.equal(stat.mode & 0o111 ? "100755" : "100644", mode);
  const bytes = fs.readFileSync(file);
  const header = `blob ${bytes.length}\0`;
  assert.equal(createHash("sha1").update(header).update(bytes).digest("hex"), id);
  const copy = join(isolated, path);
  fs.mkdirSync(dirname(copy), { recursive: true });
  fs.writeFileSync(copy, bytes, { flag: "wx", mode: mode === "100755" ? 0o755 : 0o644 });
  assert(fs.readFileSync(copy).equals(bytes));
  rows.push({ mode, path, sha256: sha(bytes), size: bytes.length });
}
assert(rows.length > 0);
rows.sort((a, b) => Buffer.compare(Buffer.from(a.path), Buffer.from(b.path)));
assert.equal(sha(rows.map((row) => `${JSON.stringify(row)}\n`).join("")), source.sha256);
process.stdout.write(revision);
