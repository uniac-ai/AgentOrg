// node scripts/coordinator/pack.mjs DIR
// Assemble just the coordinator, the browser opener and this release's frontend archive.
// The release workflow has built the workspaces and populated npm's cache from the lockfile.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const source = fileURLToPath(new URL("../../", import.meta.url));
const read = (file) => JSON.parse(readFileSync(file, "utf8"));
const dir = resolve(process.argv[2] ?? ".");
const { version } = read(join(source, "packages/app/package.json"));
const page = join(dir, `agentorg-frontend-${version}.tgz`);
const folders = [
  "wire",
  "sdk",
  "interfaces",
  "coordinator/hub",
  "coordinator/mcp",
  "coordinator/manager",
  "coordinator/gateway",
  "coordinator/start",
  "person/cli",
].map((name) => `packages/${name}`);
const work = mkdtempSync(join(tmpdir(), "coordinator-pack-"));
const output = join(work, "agentorg");
const put = (file, value) =>
  writeFileSync(join(output, file), `${JSON.stringify(value, null, 2)}\n`);
try {
  mkdirSync(output);
  const lock = read(join(source, "package-lock.json"));
  const { license, engines } = lock.packages[""];
  const manifest = {
    name: "agentorg",
    private: true,
    type: "module",
    version,
    license,
    engines,
    workspaces: folders,
  };
  put("package.json", manifest);
  lock.packages[""] = { ...manifest };
  lock.version = version;
  for (const folder of folders) {
    const dest = join(output, folder);
    const spec = read(join(source, folder, "package.json"));
    mkdirSync(dest, { recursive: true });
    delete spec.devDependencies;
    delete spec.scripts;
    put(`${folder}/package.json`, spec);
    for (const file of spec.files)
      cpSync(join(source, folder, file), join(dest, file), { recursive: true });
    for (const entry of Object.values(spec.exports))
      if (!existsSync(join(dest, entry.default))) throw new Error(`Missing build of ${spec.name}`);
  }
  // Exclude the other workspaces entirely. A missing production dependency must fail the pack.
  for (const [key, entry] of Object.entries(lock.packages)) {
    if (
      (key.startsWith("packages/") &&
        !folders.some((dir) => key === dir || key.startsWith(`${dir}/`))) ||
      (entry.link && !folders.includes(entry.resolved))
    )
      delete lock.packages[key];
  }
  put("package-lock.json", lock);
  execFileSync(
    "npm",
    ["ci", "--offline", "--ignore-scripts", "--omit=dev", "--no-fund", "--no-audit"],
    { cwd: output },
  );
  rmSync(join(output, "package-lock.json"));
  const installed = read(join(output, "node_modules/.package-lock.json"));
  const forbidden = [
    "@agentorg/agent-provider",
    "@agentorg/computer-sdk",
    "@agentorg/computer",
    "@agentorg/looper",
    "@agentorg/mac-install",
    "@agentorg/memory",
    "@agentorg/summary",
    "@agentorg/shell",
    "assistant",
    "chatgpt",
  ];
  for (const key of Object.keys(installed.packages)) {
    if (forbidden.some((name) => key.endsWith(`node_modules/${name}`)))
      throw new Error(`Unexpected package ${key}`);
  }
  cpSync(join(source, "LICENSE"), join(output, "LICENSE"));
  cpSync(join(source, "scripts/coordinator/start.mjs"), join(output, "start.mjs"));
  cpSync(join(source, "scripts/coordinator/place.mjs"), join(output, "place.mjs"));
  execFileSync("tar", ["-xzf", page, "-C", output, "frontend"]);
  const frontend = read(join(output, "frontend/frontend.json"));
  if (frontend.version !== version) throw new Error("Mismatched frontend version.");
  for (const file of [
    "index.html",
    "app.js",
    "app.css",
    "THIRD_PARTY_LICENSES.txt",
    "LICENSE",
    "NOTICE",
  ])
    if (!existsSync(join(output, "frontend", file)))
      throw new Error(`Missing frontend file ${file}`);
  put("coordinator.json", {
    version,
    frontend: createHash("sha256").update(readFileSync(page)).digest("hex"),
  });
  const archive = join(dir, `agentorg-coordinator-${version}.tgz`);
  const owner =
    process.platform === "darwin"
      ? ["--uid", "0", "--gid", "0", "--uname", "root", "--gname", "root"]
      : ["--owner=0", "--group=0"];
  execFileSync("tar", ["-czf", archive, ...owner, "-C", work, "agentorg"], {
    env: { ...process.env, COPYFILE_DISABLE: "1" },
  });
  console.log(archive);
} finally {
  rmSync(work, { recursive: true, force: true });
}
