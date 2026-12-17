// Write the two standalone web downloads from disposable staging trees. The callers own
// the contents. This is the only place that sets archive metadata or compresses those trees.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { basename, dirname, join, relative, resolve } from "node:path";
import { pipeline } from "node:stream/promises";
import { createGzip } from "node:zlib";

// POSIX ustar has no extended headers. In particular, COPYFILE_DISABLE alone still lets
// macOS store extended attributes. Pass an explicit list including directories.
const options =
  process.platform === "darwin"
    ? [
        "--uid",
        "0",
        "--gid",
        "0",
        "--uname",
        "root",
        "--gname",
        "root",
        "--no-acls",
        "--no-fflags",
        "--no-xattrs",
        "--no-mac-metadata",
      ]
    : ["--owner=root:0", "--group=root:0", "--no-acls", "--no-xattrs", "--no-selinux"];

function entries(stage, root) {
  const names = [];
  const targets = new Set();
  const links = new Map();
  function visit(name) {
    const path = join(stage, name);
    const stat = fs.lstatSync(path);
    const leaf = basename(name);
    if (leaf.startsWith("._") || leaf === ".DS_Store" || leaf === "__MACOSX" || leaf.includes("\\"))
      throw new Error("Unexpected archive path");
    if (stat.isSymbolicLink()) {
      links.set(name, fs.readlinkSync(path));
      if (process.platform === "darwin") fs.lchmodSync(path, 0o777);
      fs.lutimesSync(path, 0, 0);
    } else {
      if (stat.isDirectory()) {
        for (const child of fs.readdirSync(path)) visit(join(name, child));
      } else if (!stat.isFile() || stat.nlink !== 1) {
        throw new Error("Expected a directory, regular file or internal link");
      }
      targets.add(name);
      fs.chmodSync(path, stat.isDirectory() || stat.mode & 0o111 ? 0o755 : 0o644);
      fs.utimesSync(path, 0, 0);
    }
    names.push(Buffer.from(`${name}\0`));
  }
  visit(root);
  // npm's workspace and bin links point directly to a member. Require its exact relative
  // path so a link cannot leave the tree or take a detour through a second symlink.
  for (const [name, link] of links) {
    const from = dirname(name);
    const target = join(from, link);
    if (!targets.has(target) || relative(from, target) !== link || name.startsWith(`${target}/`))
      throw new Error("Unsafe archive link");
  }
  return Buffer.concat(names.sort(Buffer.compare));
}

export async function writeWebArchive(stage, root, destination) {
  if (!["frontend", "agentorg"].includes(root) || !fs.lstatSync(join(stage, root)).isDirectory())
    throw new Error("Unexpected archive root");
  const input = entries(stage, root);
  const work = fs.mkdtempSync(join(dirname(resolve(destination)), ".archive-"));
  const plain = join(work, "contents.tar");
  const packed = join(work, "contents.tgz");
  try {
    const tar = spawnSync(
      "tar",
      ["-cf", plain, "--format=ustar", ...options, "--no-recursion", "--null", "-T", "-"],
      {
        cwd: stage,
        input,
        stdio: "pipe",
        env: { PATH: process.env.PATH, LC_ALL: "C", COPYFILE_DISABLE: "1" },
      },
    );
    // bsdtar can omit an overlong path, write a diagnostic and still exit successfully.
    if (tar.error || tar.status !== 0 || tar.stderr.length)
      throw new Error("tar could not write the complete archive");
    await pipeline(
      fs.createReadStream(plain),
      createGzip({ level: 9 }),
      fs.createWriteStream(packed),
    );
    fs.renameSync(packed, destination);
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
}
