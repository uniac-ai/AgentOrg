import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { gunzipSync } from "node:zlib";
import { writeWebArchive } from "./release-archive.mjs";

function folder(t) {
  const dir = fs.mkdtempSync(join(tmpdir(), "web-archive-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("equivalent trees make one clean archive despite order, times, modes and Mac attributes", async (t) => {
  const dir = folder(t);
  async function pack(second) {
    const stage = join(dir, second ? "second" : "first");
    const root = join(stage, "frontend");
    fs.mkdirSync(root, { recursive: true });
    const files = ["a file", "b"];
    for (const name of second ? files.reverse() : files) {
      const file = join(root, name);
      fs.writeFileSync(file, name);
      fs.chmodSync(file, second ? 0o600 : 0o644);
      fs.utimesSync(file, 0, second ? 123456 : 789123);
      if (second && process.platform === "darwin")
        execFileSync("xattr", ["-w", "com.example.test", "host-metadata", file]);
    }
    const output = join(stage, "frontend.tgz");
    await writeWebArchive(stage, "frontend", output);
    return fs.readFileSync(output);
  }
  const bytes = await pack(false);
  assert.ok(bytes.equals(await pack(true)));
  assert.equal(bytes.readUInt32LE(4), 0); // gzip mtime
  const raw = gunzipSync(bytes);
  assert.ok(!raw.includes("host-metadata") && !raw.includes("xattr."));
  // Let the host tar read ownership independently. GNU prints user/group, BSD separates them.
  for (const numeric of [false, true]) {
    const args = ["-tvf", "-", ...(numeric ? ["--numeric-owner"] : [])];
    const lines = execFileSync("tar", args, { input: raw, encoding: "utf8" }).trim().split("\n");
    assert.equal(lines.length, 3);
    for (const line of lines)
      assert.ok(
        (numeric
          ? /^\S+\s+(?:\d+\s+0\s+0|0\/0)\s/
          : /^\S+\s+(?:\d+\s+root\s+root|root\/root)\s/
        ).test(line),
      );
  }
  execFileSync("tar", ["-xpf", "-", "-C", dir], { input: raw });
  const file = join(dir, "frontend/a file");
  assert.equal(fs.readFileSync(file, "utf8"), "a file");
  assert.equal(fs.statSync(file).mtimeMs, 0);
  assert.equal(fs.statSync(file).mode & 0o777, 0o644);
});

test("npm workspace and executable links stay relative and usable in the extracted tree", async (t) => {
  const dir = folder(t);
  const output = join(dir, "agentorg.tgz");
  const root = join(dir, "agentorg");
  for (const part of ["node_modules/@agentorg", "node_modules/.bin", "packages/cli"])
    fs.mkdirSync(join(root, part), { recursive: true });
  fs.writeFileSync(join(root, "packages/cli/tool"), "tool", { mode: 0o700 });
  fs.symlinkSync("../../packages/cli", join(root, "node_modules/@agentorg/cli"));
  fs.symlinkSync("../../packages/cli/tool", join(root, "node_modules/.bin/tool"));
  await writeWebArchive(dir, "agentorg", output);
  fs.rmSync(root, { recursive: true });
  execFileSync("tar", ["-xpzf", output, "-C", dir]);
  assert.equal(fs.readlinkSync(join(root, "node_modules/@agentorg/cli")), "../../packages/cli");
  const tool = join(root, "node_modules/.bin/tool");
  assert.equal(fs.readlinkSync(tool), "../../packages/cli/tool");
  assert.equal(fs.statSync(tool).mode & 0o777, 0o755);
  assert.equal(fs.readFileSync(tool, "utf8"), "tool");
});

test("reject unsafe paths and links without altering another tree or the previous archive", async (t) => {
  const dir = folder(t);
  const root = join(dir, "frontend");
  const outside = join(dir, "outside");
  const output = join(dir, "result.tgz");
  fs.mkdirSync(root);
  fs.writeFileSync(outside, "untouched");
  fs.utimesSync(outside, 123, 123);
  fs.writeFileSync(output, "previous");
  await assert.rejects(writeWebArchive(dir, "../frontend", output), /archive root/);
  const link = join(root, "item");
  for (const target of [outside, "../outside", "missing", "../frontend/item"]) {
    fs.symlinkSync(target, link);
    await assert.rejects(writeWebArchive(dir, "frontend", output), /archive link/);
    fs.unlinkSync(link);
  }
  fs.linkSync(outside, link);
  await assert.rejects(writeWebArchive(dir, "frontend", output), /regular file/);
  fs.unlinkSync(link);
  fs.writeFileSync(join(root, "._item"), "metadata");
  await assert.rejects(writeWebArchive(dir, "frontend", output), /archive path/);
  assert.equal(fs.statSync(outside).mtimeMs, 123000);
  assert.equal(fs.readFileSync(output, "utf8"), "previous");
});

test("a failed tar leaves no partial download or scratch files", async (t) => {
  const dir = folder(t);
  fs.mkdirSync(join(dir, "frontend"));
  // A single component longer than ustar's name field cannot be split at a slash.
  fs.writeFileSync(join(dir, "frontend", "x".repeat(120)), "too long");
  await assert.rejects(writeWebArchive(dir, "frontend", join(dir, "page.tgz")), /complete archive/);
  assert.deepEqual(fs.readdirSync(dir), ["frontend"]);
});
