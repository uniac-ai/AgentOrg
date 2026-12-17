// Build the relocatable desktop tree and the three detached Node roles from a clean workspace build.
import { execFileSync } from "node:child_process";
import {
  chmodSync,
  constants,
  copyFileSync,
  cpSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { putCoordinator } from "./coordinator/assets.mjs";
import { verifyBundledComputer, verifyComputerInput } from "./mac-app/computer-input.mjs";
import { connector, playwright, sdk, service } from "./mac-app/computer-inventory.mjs";
import { writeWebArchive } from "./release-archive.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const read = (path) => JSON.parse(readFileSync(join(root, path), "utf8"));
const app = read("packages/app/package.json");
const frontend = ["zod", "ws", "@agentorg/person-cli"];
const provider = ["zod", "@agentorg/agent-provider"];
const entries = {
  frontend,
  provider,
  coordinator: [...frontend, "@agentorg/coordinator"],
  desktop: [...frontend, ...provider, "@agentorg/coordinator"],
};

// The normal role graph is flat. The computer packages are a separate physical install
// inside the app, including their own SDK, which must never replace the workspace SDK.
export function dependencies(role, packages) {
  if (!Object.hasOwn(entries, role)) throw new Error("Unknown distribution role.");
  const closure = new Map();
  function add(name, parent) {
    const path = `node_modules/${name}`;
    const dependency = packages[path];
    if (!dependency || packages[`${parent}/${path}`])
      throw new Error(`Expected one root installation of ${name}.`);
    if (closure.has(name)) return;
    const folder = dependency.link ? dependency.resolved : path;
    const spec = packages[folder];
    if (!spec?.version || (dependency.link && !packages[""].workspaces.includes(folder)))
      throw new Error(`Invalid locked package ${name}.`);
    closure.set(name, folder);
    const required = Object.keys(spec.dependencies ?? {});
    const peers = Object.keys(spec.peerDependencies ?? {}).filter(
      (peer) => !spec.peerDependenciesMeta?.[peer]?.optional,
    );
    for (const child of [...required, ...peers]) add(child, folder);
  }
  for (const entry of entries[role]) add(entry, "packages/app");
  if (role === "desktop") {
    const local = (name, version) => {
      const folder = `packages/app/node_modules/${name}`;
      const locked = packages[folder];
      if (!version || locked?.version !== version || locked.link || closure.has(name))
        throw new Error(`Invalid locked desktop dependency ${name}.`);
      if (!name.includes("/node_modules/")) closure.set(name, folder);
      return locked.dependencies;
    };
    const host = packages["packages/app"];
    const server = local(service, host.devDependencies[service]);
    const client = local(connector, host.dependencies[connector]);
    local(playwright, server[playwright]);
    local(sdk, client["@agentorg/sdk"]);
  }
  return closure;
}

// Unlike workspace copies, the connector includes its own published SDK and its bundled
// implementations. Copy only physical files as data, including the nested notices.
export function copyVendor(source, destination) {
  const info = lstatSync(source);
  if (info.isFile() && info.nlink === 1) {
    copyFileSync(source, destination, constants.COPYFILE_EXCL);
    chmodSync(destination, 0o644);
    return;
  }
  if (!info.isDirectory() || basename(source) === ".bin")
    throw new Error("Unexpected vendor entry.");
  mkdirSync(destination, { recursive: true });
  for (const name of readdirSync(source)) copyVendor(join(source, name), join(destination, name));
}

// The input verifier has assembled the complete nested SDK. No second install or fallback.
export function copyComputer({ modules, manifest }, out) {
  for (const name of [service, connector, playwright])
    copyVendor(join(modules, name), join(out, "node_modules", name));
  copyVendor(manifest, join(out, "desktop.json"));
}

function copy(source, destination) {
  cpSync(join(root, source), destination, {
    recursive: true,
    filter(path) {
      if (basename(path) === "node_modules") return false;
      if (lstatSync(path).isSymbolicLink()) throw new Error("Unexpected link in runtime files.");
      return true;
    },
  });
}

const put = (file, value) => writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);

function entry(role, out, page) {
  mkdirSync(join(out, "dist", "src"), { recursive: true });
  put(join(out, "package.json"), {
    name: app.name,
    agentorgRole: role,
    private: true,
    version: app.version,
    license: app.license,
    type: "module",
    engines: { node: ">=24" },
    exports: { "./distribution": app.exports["./distribution"].default },
  });
  const files = ["config", "distribution", "enrollment"];
  if (role === "desktop")
    files.push("desktop-computer", "computer-service", "work-folders", "folder-control");
  if (role !== "provider") {
    files.push("frontend");
    cpSync(page, join(out, "frontend"), { recursive: true });
    for (const file of ["signin.html", "signin.js"])
      copy(`packages/coordinator/gateway/static/${file}`, join(out, "bootstrap", file));
  }
  for (const file of files)
    copy(`packages/app/dist/src/${file}.js`, join(out, "dist", "src", `${file}.js`));
  const launcher = role === "desktop" ? "launch.mjs" : "run.mjs";
  copy(`scripts/coordinator/${launcher}`, join(out, launcher));
  if (role === "desktop") copy("scripts/coordinator/place.mjs", join(out, "place.mjs"));
  copy("LICENSE", join(out, "LICENSE"));
  // The detached provider receives only the browser capability, not the owner's commands.
  if (role === "provider") {
    const folder = join(out, "node_modules", "@agentorg/person-cli");
    const { name, version, license, type, exports } = read("packages/person/cli/package.json");
    copy("packages/person/cli/dist/src/browser.js", join(folder, "dist/src/browser.js"));
    put(join(folder, "package.json"), {
      name,
      version,
      license,
      type,
      exports: { "./browser": exports["./browser"].default },
    });
  }
}

function stage(role, out, page, packages, computer) {
  if (role === "coordinator") {
    mkdirSync(out);
    put(join(out, "package.json"), {
      name: "agentorg",
      agentorgRole: role,
      private: true,
      type: "module",
      version: app.version,
      license: app.license,
      engines: { node: ">=24" },
    });
    putCoordinator(out, page, true);
  } else entry(role, out, page);
  for (const [name, folder] of dependencies(role, packages)) {
    // These lock entries are verified against the private input and relocated payload.
    if (role === "desktop" && folder.startsWith("packages/app/node_modules/")) continue;
    const dest = join(out, "node_modules", name);
    const spec = read(`${folder}/package.json`);
    if (spec.name !== name || spec.version !== packages[folder].version)
      throw new Error(`Installed package does not match the lock for ${name}.`);
    if (folder.startsWith("node_modules/")) {
      copy(folder, dest);
      continue;
    }
    mkdirSync(dest, { recursive: true });
    delete spec.scripts;
    delete spec.devDependencies;
    put(join(dest, "package.json"), spec);
    for (const file of spec.files) copy(join(folder, file), join(dest, file));
  }
  if (role === "desktop") {
    copyComputer(computer, out);
    verifyBundledComputer(out);
  }
}

async function build(destination, input) {
  if (process.platform !== "darwin" || process.arch !== "arm64")
    throw new Error("The desktop stage requires an Apple silicon Mac.");
  const computer = verifyComputerInput(input);
  const { version } = app;
  const { packages } = read("package-lock.json");
  if (packages["packages/app"].version !== version) throw new Error("App version mismatch.");
  mkdirSync(destination);
  const work = mkdtempSync(join(tmpdir(), "agentorg-roles-"));
  const run = (...args) => execFileSync(process.execPath, args, { cwd: root });
  try {
    // The legacy static artifact stays in staging. Reuse its assets and notices in every role.
    const name = `agentorg-frontend-${version}.tgz`;
    run("packages/app/scripts/pack.js", "--frontend", work);
    execFileSync("tar", ["-xzf", join(work, name), "-C", work, "frontend"]);
    const page = join(work, "frontend");
    const out = join(work, "agentorg");
    for (const role of ["frontend", "provider", "coordinator"]) {
      stage(role, out, role === "coordinator" ? join(destination, name) : page, packages);
      const file = `agentorg-${role}-${version}${role === "provider" ? "-mac-arm64" : ""}.tgz`;
      await writeWebArchive(work, "agentorg", join(destination, file));
      rmSync(out, { recursive: true });
    }
    stage("desktop", join(destination, "agentorg"), page, packages, computer);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.argv.length !== 4 || !process.argv[2] || !process.argv[3])
    throw new Error("Provide a new staging directory and the verified desktop input.");
  await build(resolve(process.argv[2]), resolve(process.argv[3]));
}
