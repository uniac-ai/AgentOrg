// Check the relocated desktop and the three extracted roles without starting them.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { verifyBundledComputer } from "./computer-input.mjs";
import { connector, playwright, sdk, service } from "./computer-inventory.mjs";

const read = (path) => JSON.parse(fs.readFileSync(path, "utf8"));
const digest = (path) => createHash("sha256").update(fs.readFileSync(path)).digest("hex");

function required(root, files) {
  for (const file of files) {
    const stat = fs.lstatSync(join(root, file));
    assert(stat.isFile() && stat.size > 0, `Missing or empty: ${file}`);
  }
}

// A workspace link can work on a developer machine and break only after delivery.
// Only the two programs in MacOS may carry native executable code.
const mach = new Set([
  0xfeedface, 0xcefaedfe, 0xfeedfacf, 0xcffaedfe, 0xcafebabe, 0xbebafeca, 0xcafebabf, 0xbfbafeca,
]);
const desktopModules = [
  "desktop-computer.js",
  "computer-service.js",
  "work-folders.js",
  "folder-control.js",
];
const modules = "Contents/Resources/agentorg/node_modules";
const desktopTrees = new Set([
  modules,
  `${modules}/${connector}/node_modules`,
  `${modules}/${sdk}/dist/node_modules`,
]);

function checkTree(root, native = new Set(), dir = "") {
  assert(fs.lstatSync(root).isDirectory());
  for (const leaf of fs.readdirSync(join(root, dir))) {
    const name = join(dir, leaf);
    const path = join(root, name);
    const stat = fs.lstatSync(path);
    assert(!/(^|\/)(\._.*|\.DS_Store|__MACOSX|\.git|\.npmrc|\.env(\..*)?)$/.test(name));
    assert(
      !/\.(app|node|dylib)$/i.test(leaf) &&
        !["node-pty", "cua-driver", "spawn-helper"].includes(leaf),
    );
    if (leaf === "node_modules")
      assert(
        native.size ? desktopTrees.has(name) : name === "node_modules",
        "Unexpected module tree",
      );
    if (!native.size) assert(leaf !== "desktop.json" && !desktopModules.includes(leaf));
    if (stat.isDirectory()) {
      checkTree(root, native, name);
      continue;
    }
    assert(stat.isFile() && stat.nlink === 1, "Links and special files cannot ship");
    if (native.size && !native.has(name)) assert(!(stat.mode & 0o111), "Executable resource");
    if (stat.size >= 4 && !native.has(name))
      assert(!mach.has(fs.readFileSync(path).readUInt32BE()), "Unexpected native code");
  }
}

export function checkInfo(info, version) {
  assert.equal(info.CFBundleIdentifier, "app.agentorg.desktop");
  assert.equal(info.CFBundleExecutable, "AgentOrg");
  assert.equal(info.CFBundleIconFile, "AgentOrg.icns");
  assert.equal(info.CFBundlePackageType, "APPL");
  assert.equal(info.CFBundleShortVersionString, version);
  assert.equal(info.CFBundleVersion, version);
  assert.equal(info.LSMinimumSystemVersion, "14.0");
  assert.equal(info.NSAppTransportSecurity, undefined, "Use the system transport policy");
}

function workspace(root, name) {
  const folder = join(root, "node_modules", name);
  const pkg = read(join(folder, "package.json"));
  assert.equal(pkg.name, name);
  required(folder, ["dist/src/index.js"]);
  return pkg;
}

function page(root, version) {
  const folder = join(root, "frontend");
  required(folder, [
    "index.html",
    "icon-16.png",
    "icon-32.png",
    "app.js",
    "app.css",
    "LICENSE",
    "NOTICE",
    "THIRD_PARTY_LICENSES.txt",
  ]);
  const info = read(join(folder, "frontend.json"));
  assert.equal(info.version, version);
  assert.equal(info.contract, 1);
  return fs
    .readdirSync(folder, { recursive: true })
    .sort()
    .filter((file) => fs.statSync(join(folder, file)).isFile())
    .map((file) => [file, digest(join(folder, file))]);
}

function checkPackage(root, role, version) {
  const pkg = read(join(root, "package.json"));
  assert(pkg.agentorgRole === role, `Expected the ${role} package role.`);
  assert.equal(pkg.version, version);
  return pkg;
}

function distribution(core, role, version) {
  const pkg = checkPackage(core, role, version);
  assert.equal(pkg.name, "@agentorg/cli");
  assert.equal(pkg.private, true);
  assert.equal(pkg.type, "module");
  assert(!("bin" in pkg || "workspaces" in pkg || "scripts" in pkg));
  assert.deepEqual(pkg.exports, { "./distribution": "./dist/src/distribution.js" });
  const modules = ["config.js", "distribution.js", "enrollment.js"];
  if (role === "desktop") {
    modules.push(...desktopModules);
    required(core, ["place.mjs"]);
  }
  if (role !== "provider") {
    modules.push("frontend.js");
    required(core, ["bootstrap/signin.html", "bootstrap/signin.js"]);
  } else assert(!fs.existsSync(join(core, "bootstrap")));
  const src = join(core, "dist/src");
  assert.deepEqual(fs.readdirSync(src).sort(), modules.sort());
  required(src, modules);
  required(core, [role === "desktop" ? "launch.mjs" : "run.mjs", "LICENSE"]);
}

function checkClosure(root, role) {
  // The detached provider can open the user's browser without any owner commands.
  if (role === "provider") {
    const folder = join(root, "node_modules/@agentorg/person-cli");
    const pkg = read(join(folder, "package.json"));
    assert.equal(pkg.name, "@agentorg/person-cli");
    assert.equal(pkg.type, "module");
    assert.deepEqual(pkg.exports, { "./browser": "./dist/src/browser.js" });
    assert.deepEqual(fs.readdirSync(folder, { recursive: true }).sort(), [
      "dist",
      "dist/src",
      "dist/src/browser.js",
      "package.json",
    ]);
    required(folder, ["dist/src/browser.js"]);
  } else workspace(root, "@agentorg/person-cli");
  assert(!fs.existsSync(join(root, "node_modules/@agentorg/mac-install")));
  const modules = join(root, "node_modules");
  if (role === "desktop") {
    verifyBundledComputer(root);
    // The connector keeps its published SDK below it. Both use the same root zod.
    const local = workspace(root, "@agentorg/sdk");
    assert.equal(local.private, true);
    assert.equal(
      local.version,
      read(new URL("../../packages/sdk/package.json", import.meta.url)).version,
    );
    const { dependencies } = read(join(modules, connector, "package.json"));
    const zod = read(join(modules, "zod/package.json"));
    assert.equal(zod.name, "zod");
    assert.equal(zod.version, dependencies.zod);
    required(modules, ["zod/LICENSE"]);
  } else {
    for (const name of [service, connector, playwright])
      assert(!fs.existsSync(join(modules, name)));
  }
  for (const [name, included] of [
    ["@agentorg/coordinator", role === "desktop" || role === "coordinator"],
    ["@agentorg/agent-provider", role === "desktop" || role === "provider"],
    ["chatgpt", role === "desktop" || role === "provider"],
  ]) {
    if (included) workspace(root, name);
    else assert(!fs.existsSync(join(root, "node_modules", name)));
  }
}

export function checkPayload(app, version) {
  const contents = join(app, "Contents");
  checkTree(app, new Set(["Contents/MacOS/AgentOrg", "Contents/MacOS/node"]));
  assert.deepEqual(fs.readdirSync(app), ["Contents"]);
  assert.deepEqual(fs.readdirSync(contents).sort(), [
    "Info.plist",
    "MacOS",
    "Resources",
    "_CodeSignature",
  ]);
  assert.deepEqual(fs.readdirSync(join(contents, "Resources")).sort(), [
    "AgentOrg.icns",
    "agentorg",
    "runtime",
  ]);
  assert.deepEqual(fs.readdirSync(join(contents, "Resources/runtime")), ["LICENSE"]);
  const programs = join(contents, "MacOS");
  assert.deepEqual(fs.readdirSync(programs).sort(), ["AgentOrg", "node"]);
  for (const name of ["AgentOrg", "node"]) {
    required(programs, [name]);
    assert(fs.statSync(join(programs, name)).mode & 0o111, "Program is not executable");
  }
  required(contents, [
    "_CodeSignature/CodeResources",
    "Resources/AgentOrg.icns",
    "Resources/runtime/LICENSE",
  ]);
  const core = join(contents, "Resources/agentorg");
  assert.deepEqual(fs.readdirSync(core).sort(), [
    "LICENSE",
    "bootstrap",
    "desktop.json",
    "dist",
    "frontend",
    "launch.mjs",
    "node_modules",
    "package.json",
    "place.mjs",
  ]);
  distribution(core, "desktop", version);
  checkClosure(core, "desktop");
  page(core, version);
  return core;
}

export function checkRoles(dir, core, version, frontendSHA) {
  const expected = page(core, version);
  for (const role of ["coordinator", "frontend", "provider"]) {
    const parent = join(dir, role);
    assert.deepEqual(fs.readdirSync(parent), ["agentorg"]);
    const root = join(parent, "agentorg");
    checkTree(root);
    checkClosure(root, role);
    if (role === "coordinator") {
      checkPackage(root, role, version);
      required(root, ["config.js", "start.mjs", "place.mjs", "LICENSE"]);
      const pair = read(join(root, "coordinator.json"));
      assert.equal(pair.version, version);
      assert.equal(pair.frontend, frontendSHA);
    } else {
      distribution(root, role, version);
    }
    if (role === "provider") assert(!fs.existsSync(join(root, "frontend")));
    else assert.deepEqual(page(root, version), expected);
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [, , app, dir, frontend] = process.argv;
  const pkg = read(new URL("../../packages/app/package.json", import.meta.url));
  const { version } = pkg;
  assert.equal(pkg.dependencies[connector], pkg.devDependencies[service]);
  const core = checkPayload(app, version);
  const plist = join(app, "Contents/Info.plist");
  const json = execFileSync("plutil", ["-convert", "json", "-o", "-", plist]);
  checkInfo(JSON.parse(json), version);
  checkRoles(dir, core, version, digest(frontend));
}
