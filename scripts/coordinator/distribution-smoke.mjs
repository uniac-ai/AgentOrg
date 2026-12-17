// node scripts/coordinator/distribution-smoke.mjs DROP
// Exercise only the delivered programs on loopback. No browser, login or model call.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { text } from "node:stream/consumers";
import { pathToFileURL } from "node:url";

const scratch = mkdtempSync(join(tmpdir(), "AgentOrg roles "));
const children = new Map();
const json = (file) => JSON.parse(readFileSync(file, "utf8"));
let phase = "archive validation";

function unpack(drop) {
  const sums = readFileSync(join(drop, "SHA256SUMS"), "utf8").trim().split("\n");
  const [, version] = /^.{64} {2}AgentOrg-(\d+\.\d+\.\d+)-mac-arm64\.zip$/.exec(sums[0]);
  const files = {
    desktop: `AgentOrg-${version}-mac-arm64.zip`,
    coordinator: `agentorg-coordinator-${version}.tgz`,
    frontend: `agentorg-frontend-${version}.tgz`,
    provider: `agentorg-provider-${version}-mac-arm64.tgz`,
  };
  assert.equal(sums.length, 4);
  const roots = {};
  for (const [role, name] of Object.entries(files)) {
    const archive = join(drop, name);
    const hash = createHash("sha256").update(readFileSync(archive)).digest("hex");
    assert(sums.includes(`${hash}  ${name}`));
    const folder = join(scratch, role);
    mkdirSync(folder);
    // The system tar on macOS handles both the app ZIP and the standalone tarballs.
    execFileSync("tar", ["-xf", archive, "-C", folder], { stdio: "ignore", timeout: 30000 });
    const root = join(
      folder,
      role === "desktop" ? "AgentOrg.app/Contents/Resources/agentorg" : "agentorg",
    );
    const manifest = json(join(root, "package.json"));
    assert.equal(manifest.version, version);
    assert.equal(manifest.agentorgRole, role);
    roots[role] = root;
  }
  const { frontend } = json(join(roots.coordinator, "coordinator.json"));
  assert(sums.includes(`${frontend}  ${files.frontend}`));
  return roots;
}

async function bounded(operation) {
  let timer;
  try {
    return await Promise.race([
      operation,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error("Timeout")), 20000);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

// The invitation goes from a dedicated pipe to stdin. Never put it in config, argv or logs.
function command(cwd, args, input) {
  const invite = args.includes("--invite");
  const child = spawn(process.execPath, args, {
    cwd,
    stdio: ["pipe", "pipe", "pipe", invite ? "pipe" : "ignore"],
  });
  let output = "";
  let pairingFailed = false;
  const ready = new Promise((done) => {
    child.stdout.on("data", (chunk) => {
      output += chunk;
      if (output.includes("\n")) done(output.trim());
    });
    child.stdout.once("end", () => done(""));
  });
  child.stderr.on("data", (chunk) => {
    if (String(chunk).trim() === "Pairing failed.") pairingFailed = true;
  });
  const exited = new Promise((done) => {
    child.on("error", () => done({ status: -1 }));
    child.once("close", (status) => {
      children.delete(child);
      done({ status, output, pairingFailed });
    });
  });
  children.set(child, exited);
  child.stdin.on("error", () => {}).end(input);
  return { child, ready, exited, invitation: invite ? text(child.stdio[3]) : undefined };
}

async function stop({ child, exited }) {
  assert(child.kill("SIGTERM"));
  assert.equal((await bounded(exited)).status, 0);
}

function owner(cwd, home) {
  return async (...args) => {
    const cmd = command(cwd, ["place.mjs", "--home", home, ...args]);
    const [result, invitation] = await bounded(Promise.all([cmd.exited, cmd.invitation]));
    assert.equal(result.status, 0);
    if (!invitation) return JSON.parse(result.output);
    assert.equal(result.output, "");
    return invitation;
  };
}

function config(name, values) {
  const file = join(scratch, `${name}.json`);
  writeFileSync(file, JSON.stringify(values), { mode: 0o600, flag: "wx" });
  return ["--config", file];
}

function origin(line) {
  assert.match(line, /^AgentOrg at http:\/\/127\.0\.0\.1:[1-9]\d*$/);
  const url = line.slice("AgentOrg at ".length);
  assert.notEqual(new URL(url).port, "7731");
  return url;
}

async function placements(place, count) {
  const { assignments, executors } = await place();
  assert.deepEqual(assignments, []);
  const online = executors.filter((item) => item.connected);
  assert.equal(online.length, count);
  return online[0]?.executor;
}

async function verify(roots) {
  phase = "coordinator without a provider or frontend";
  const home = join(scratch, "server home");
  const server = command(roots.coordinator, [
    "start.mjs",
    ...config("server", { mode: "coordinator", home, noFrontend: true }),
    "--invite",
    "frontend",
  ]);
  const coordinator = origin(await bounded(server.ready));
  const grant = await bounded(server.invitation);
  const place = owner(roots.coordinator, home);
  await placements(place, 0);
  const get = (url, path) =>
    fetch(url + path, { redirect: "error", signal: AbortSignal.timeout(5000) });
  assert.equal((await get(coordinator, "/app.js")).status, 404);

  phase = "frontend pairing and local bootstrap";
  const run = async (mode, name, invitation, target = coordinator, wrongPackage) => {
    const home = join(scratch, `${name} home`);
    const args = ["run.mjs", ...config(name, { mode, coordinator: target, home }), "--pair"];
    if (wrongPackage) {
      const rejected = await bounded(command(roots[wrongPackage], args, invitation).exited);
      assert.equal(rejected.status, 1);
      assert(!rejected.pairingFailed && !existsSync(home));
    }
    return command(roots[mode], args, invitation);
  };
  const page = await run("frontend", "page", grant, coordinator, "provider");
  const url = origin(await bounded(page.ready));
  for (const [path, folder] of [
    ["/app.js", "frontend"],
    ["/signin.js", "bootstrap"],
  ]) {
    const reply = await get(url, path);
    assert.equal(reply.status, 200);
    assert(
      Buffer.from(await reply.arrayBuffer()).equals(
        readFileSync(join(roots.frontend, folder, path)),
      ),
    );
  }
  assert.equal((await get(url, "/provider/open")).status, 403);
  phase = "one-use and role checks";
  for (const [name, invite] of [
    ["replay", grant],
    ["wrong role", await place("--invite", "provider")],
  ]) {
    const refused = await run("frontend", name, invite);
    const failed = await bounded(refused.exited);
    assert.equal(failed.status, 1);
    assert(failed.pairingFailed);
  }
  await stop(page);

  phase = "detached provider registration and reconnect";
  const provider = await run(
    "provider",
    "provider",
    await place("--invite", "provider"),
    coordinator,
    "frontend",
  );
  assert.equal(await bounded(provider.ready), "AgentOrg provider ready.");
  const id = await placements(place, 1);
  assert(id);
  await stop(provider);
  const resumed = command(roots.provider, ["run.mjs", "--config", join(scratch, "provider.json")]);
  assert.equal(await bounded(resumed.ready), "AgentOrg provider ready.");
  assert.equal(await placements(place, 1), id);
  const { devices } = await place("--devices");
  assert.deepEqual(devices.map(({ role }) => role).sort(), ["owner", "provider"]);
  phase = "device revocation";
  for (const device of devices) await place("--revoke", device.id);
  assert.equal((await bounded(resumed.exited)).status, 1);
  assert.deepEqual((await place("--devices")).devices, []);
  await placements(place, 0);

  // Exercise the ZIP's importable entry. Never start the native host or call open().
  phase = "desktop connection to the separate coordinator";
  const { startDistribution } = await import(
    pathToFileURL(join(roots.desktop, "dist/src/distribution.js")).href
  );
  const invitation = JSON.parse(await place("--invite", "desktop"));
  assert.equal(invitation.origin, coordinator);
  const connected = await startDistribution(
    { mode: "connect", home: join(scratch, "connected home"), coordinator },
    { code: invitation.code },
  );
  try {
    await placements(place, 1);
  } finally {
    await connected.close();
  }
  assert.equal((await place("--devices")).devices.length, 2);
  await stop(server);
  assert(!existsSync(join(home, "hub.lock")));

  phase = "desktop local coordinator and owner commands";
  const localHome = join(scratch, "local home");
  const local = await startDistribution({ mode: "local", home: localHome });
  try {
    const manage = owner(roots.desktop, join(localHome, "coordinator"));
    await placements(manage, 1);
    assert.deepEqual((await manage("--devices")).devices, []);
    const paired = await run(
      "frontend",
      "local page",
      await manage("--invite", "frontend"),
      local.url,
    );
    origin(await bounded(paired.ready));
    const { devices } = await manage("--devices");
    assert.equal(devices.length, 1);
    assert.equal(devices[0].role, "owner");
    await manage("--revoke", devices[0].id);
    assert.deepEqual((await manage("--devices")).devices, []);
    await stop(paired);
  } finally {
    await local.close();
  }
  assert(!existsSync(join(localHome, "coordinator", "hub.lock")));
  assert.equal(children.size, 0);
}

try {
  assert.equal(process.argv.length, 3);
  process.env.HOME = scratch;
  process.env.TMPDIR = scratch;
  await verify(unpack(resolve(process.argv[2])));
  console.log(
    "Verified all four archives, standalone pairing, restart, revocation and both desktop modes.",
  );
} catch {
  console.error(`AgentOrg distribution check failed during ${phase}.`);
  process.exitCode = 1;
} finally {
  for (const child of children.keys()) child.kill("SIGKILL");
  await Promise.all(children.values());
  rmSync(scratch, { recursive: true, force: true });
}
