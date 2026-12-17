#!/usr/bin/env bash
# Install the packed CLI locally, globally and through a registry. Check the bundled
# programs, assignment to the local executor, the paired frontend and a real restart.
# A 0.0.5 home has package Actors but no executor registry. Later published versions
# each create an agent and conversation with their own CLI. Check the layout they
# actually wrote: refuse executor-owned data unchanged or resume coordinator-owned
# data, then use the original CLI again. Run after `npm run build`.
set -euo pipefail

root="$(cd "$(dirname "$0")/.." && pwd)"
if [ ! -f "$root/packages/app/dist/src/cli.js" ]; then
  echo "Build first: npm run build" >&2
  exit 1
fi

work="$(mktemp -d "${TMPDIR:-/tmp}/agentorg-smoke.XXXXXX")"
pid=""
hubpid=""
regpid=""
servicepid=""
service=""
computerdata=""
# The computers the homes made, by id, as the smoke's own AgentComputer service lists them, each
# written to $work/computers once: the container of one is named agentcomputer-<id>.
record_computers() {
  [ -n "$servicepid" ] && kill -0 "$servicepid" 2>/dev/null || return 0
  HOME="$work/account" node "$service" list --data "$computerdata" 2>/dev/null |
    node -e '
      const { existsSync, readFileSync } = require("fs");
      const file = process.argv[1];
      const had = existsSync(file) ? readFileSync(file, "utf8").split("\n") : [];
      for (const { computerID } of JSON.parse(readFileSync(0, "utf8")))
        if (/^[\w-]+$/.test(computerID) && !had.includes(computerID)) console.log(computerID);
    ' "$work/computers" >>"$work/computers" || true
}
cleanup() {
  # Each computer the homes made is removed by its id, on success and on failure: through the
  # service while it runs, else its container by name.
  record_computers
  if [ -s "$work/computers" ]; then
    while read -r id; do
      HOME="$work/account" node "$service" kill "$id" --data "$computerdata" >/dev/null 2>&1 ||
        HOME="$work/account" docker rm -f "agentcomputer-$id" >/dev/null 2>&1 || true
    done <"$work/computers"
  fi
  for p in "$pid" "$hubpid" "$regpid" "$servicepid"; do
    if [ -n "$p" ] && kill -0 "$p" 2>/dev/null; then
      kill -TERM "$p" 2>/dev/null || true
      wait "$p" 2>/dev/null || true
    fi
  done
  rm -rf "$work"
}
trap cleanup EXIT

step() { echo "== $*"; }
# Start `agentorg` ($1) on a home ($2) in the background as $pid, logging to $3, until it serves.
# This build's starts pass --port 0: its default port, 7731, is the person's, and a check never takes
# it. So does each start of a published version from 0.0.10 on, since 0.0.22 has that default too;
# those before 0.0.10 predate it and take any free port already.
start_on() {
  # An account folder of its own, so no AgentOrg Mac of this machine's is looked at.
  HOME="$work/account" "$1" --no-open --home "$2" "${@:4}" >"$3" 2>&1 &
  pid=$!
  for _ in $(seq 1 120); do
    grep -q '^AgentOrg at http' "$3" && return 0
    kill -0 "$pid" 2>/dev/null || { cat "$3" >&2; exit 1; }
    sleep 0.5
  done
  echo "No address after 60 s" >&2
  cat "$3" >&2
  exit 1
}
# The Installer's and ChatGPT's ids on a home ($2), once both run and are connected, by `agentorg`
# ($1); a failure after 60 s.
both_ready() {
  for _ in $(seq 1 120); do
    if "$1" actors --home "$2" >"$work/ready.json" 2>/dev/null &&
      node -e '
        const { actors } = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
        const up = (name) => actors.find((a) => a.name === name && a.state === "running" && a.connected);
        const [i, c] = [up("Installer"), up("ChatGPT")];
        if (!i || !c) process.exit(1);
        console.log(`Installer=${i.actorId} ChatGPT=${c.actorId}`);
      ' "$work/ready.json"; then
      return 0
    fi
    sleep 0.5
  done
  return 1
}
stop_app() {
  kill -TERM "$pid"
  wait "$pid"
  pid=""
}
# Make a connection to the MCP test fixture with `agentorg` ($1) on a home ($2), once a way to
# connect is offered there, and print its id; nothing if none is offered in time.
fixture_connection() {
  for _ in $(seq 1 120); do
    "$1" call connections providers --home "$2" >"$work/mcp.json" 2>/dev/null &&
      grep -Eq '"kind": ?"command"' "$work/mcp.json" && break
    kill -0 "$pid" 2>/dev/null || return 0
    sleep 0.5
  done
  grep -Eq '"kind": ?"command"' "$work/mcp.json" || return 0
  "$1" call connections create "$(node -e '
    const { providers: [one] } = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
    console.log(JSON.stringify({
      provider: one.provider, kind: "command", name: "Fixture",
      params: { command: process.execPath, args: [process.argv[2]] },
    }));
  ' "$work/mcp.json" "$root/packages/coordinator/mcp/dist/test/fixtures/server.js")" --home "$2" |
    node -e 'console.log(JSON.parse(require("fs").readFileSync(0, "utf8")).connection)'
}

# The computer and web units a version's `agents units` ($1) offers, filled in as a person would, as
# the JSON of a stack's units: this computer, read-only, working in a folder ($2), with no screen
# and no browser; and Exa's web search. Only the fields that version's form has are given.
computer_and_web() {
  node -e '
    const { units } = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
    const computer = units.find((unit) => unit.id === "computer");
    const web = units.find((unit) => unit.id === "web");
    if (!computer || !web) process.exit(1);
    const answers = {
      kind: "this", service: "local", workspace: process.argv[2], access: "read",
      screen: "off", ownBrowser: "none", browser: false,
    };
    const values = Object.fromEntries(
      computer.form.filter((field) => field.id in answers).map((field) => [field.id, answers[field.id]]),
    );
    console.log(JSON.stringify([
      { provider: computer.provider, unit: "computer", values },
      { provider: web.provider, unit: "web", values: { service: "exa" } },
    ]));
  ' "$1" "$2"
}

# Verify the old program actually saved this agent. Compare the entire stopped home in
# memory, including empty directories, links and metadata. Never print file contents.
refuse_home() {
  HOME="$work/account" NODE_NO_WARNINGS=1 node -e '
    const assert = require("node:assert/strict");
    const { spawnSync } = require("node:child_process");
    const { createHash } = require("node:crypto");
    const { lstatSync, readdirSync, readFileSync, readlinkSync } = require("node:fs");
    const { join } = require("node:path");
    const [cli, home, agent] = process.argv.slice(1);
    const registry = join(home, "programs", "agents", "agents.json");
    assert(Object.hasOwn(JSON.parse(readFileSync(registry, "utf8")), agent), "Missing old agent");
    function snapshot() {
      const hash = createHash("sha256");
      for (const path of ["", ...readdirSync(home, { recursive: true }).sort()]) {
        const file = join(home, path);
        const s = lstatSync(file, { bigint: true });
        hash.update(JSON.stringify([path, s.mode, s.ino, s.uid, s.gid, s.size, s.mtimeNs, s.ctimeNs].map(String)));
        if (s.isFile()) hash.update(readFileSync(file));
        if (s.isSymbolicLink()) hash.update(readlinkSync(file));
      }
      return hash.digest("hex");
    }
    const before = snapshot();
    const result = spawnSync(cli, ["--no-open", "--port", "0", "--home", home],
      { timeout: 30000, encoding: "utf8" });
    assert.equal(snapshot(), before, "The refused home changed");
    assert.ifError(result.error);
    assert.equal(result.status, 1);
    assert(result.stdout === "", "The refused app wrote to stdout");
    assert(result.stderr === "This home contains executor-owned agents. Preserve it and start the coordinator in a new home.\n",
      "Expected the executor-owned home diagnostic");
  ' "$agentorg" "$1" "$2"
}

# Read one specific agent, even if the CLI also created its own Assistant. Save only
# its public bindings, chat slot and test messages to compare across starts.
check_agent() {
  node --input-type=module -e '
    import assert from "node:assert/strict";
    import { spawnSync } from "node:child_process";
    import { existsSync, readFileSync, writeFileSync } from "node:fs";
    import { join } from "node:path";
    import { setTimeout as delay } from "node:timers/promises";
    const [file, cli, home, version, agent, connection, phase, sibling, ...required] = process.argv.slice(1);
    // Startup serves before the programs connect. Retry reads only, never a send.
    async function call(slot, method, input = {}, ready) {
      const end = Date.now() + 60000;
      do {
        const result = spawnSync(cli, ["call", slot, method, JSON.stringify(input), "--home", home],
          { encoding: "utf8", timeout: 15000 });
        assert.ifError(result.error);
        if (result.status === 0) {
          const value = JSON.parse(result.stdout);
          if (!ready || ready(value)) return value;
        }
        if (!ready) break;
        await delay(250);
      } while (Date.now() < end);
      throw new Error(`${version} ${phase}: ${slot}.${method} did not answer as expected`);
    }

    const seed = phase === "seed";
    const saved = seed ? {} : JSON.parse(readFileSync(file, "utf8"));
    const running = ({ agents }) => agents.some(a => a.agent === agent && a.status.state === "running");
    await call("agents", "list", {}, running);
    const { bindings } = await call("bindings", "list", { actor: "person" });
    const slot = bindings.find(b => b.provider === agent && b.export === "chat")?.slot;
    assert(slot, "Missing agent chat");
    if (!seed) assert.equal(slot, saved.slot);
    await call(slot, "state", {}, () => true);
    if (seed || phase === "resume") {
      const text = seed ? `Said on ${version}.` : "And on this build.";
      const sent = await call(slot, "send", { text });
      if (seed) {
        // 0.0.7 through 0.0.9 require the id of the chat their send created.
        saved.query = sent.chat ? { chat: sent.chat } : {};
        saved.said = [];
      }
      saved.said.push(text);
    }
    const { messages } = await call(slot, "history", saved.query);
    assert.deepEqual(messages.filter(m => m.role === "user").map(m => m.text), saved.said);
    const own = (await call("bindings", "list", { actor: agent })).bindings.filter(b => b.consumer === agent);
    const bound = own.map(b => [b.slot, b.interface, b.provider, b.export]).sort();
    for (const name of ["model", "fixture", ...required])
      assert(own.some(b => b.slot === name), `Missing binding ${name}`);
    if (!seed) assert.deepEqual(bound, saved.bound);
    await call("connections", "get", { connection },
      ({ status }) => status.state === "connected" && status.tools.length > 0);

    const { actors } = await call("actors", "list", {}, ({ actors }) =>
      own.filter(b => ["computer", "web"].includes(b.slot))
        .every(b => actors.some(a => a.actorId === b.provider && a.connected)));
    if (required.includes("computer"))
      assert.equal(actors.filter(a => a.name === "Computers" && a.connected).length, 1);
    const legacy = existsSync(join(home, "programs", "agents", "agents.json"));
    assert.equal(existsSync(join(home, "programs", "agent-state.db")), !legacy, "Unknown or mixed home layout");
    if (!seed) assert.equal(legacy, !saved.programs, "The storage layout changed");
    if (!legacy) {
      const executor = actors.find(a => a.name === "Executor" && a.connected)?.actorId;
      const placement = actors.find(a => a.name === "AgentOrg" && a.connected)?.actorId;
      assert(executor && placement && executor !== placement);
      assert(bindings.some(b => b.slot === "placement" && b.provider === placement));
      const { executors, assignments } = await call("placement", "list");
      assert.deepEqual(executors, [{ executor, connected: true }]);
      for (const id of [agent, sibling].filter(Boolean))
        assert(assignments.some(a => a.agent === id && a.executor === executor && a.active && a.stopped === false),
          "Missing active assignment");
      if (sibling) assert.equal(assignments.length, 2);
      if (!seed) assert.deepEqual([placement, executor], saved.programs);
      saved.programs = [placement, executor];
    }
    if (phase === "resume") {
      await call(slot, "state", {}, result => result.state === "idle");
      const { composition } = await call("agents", "get", { agent });
      const tools = new Set(composition.flatMap(part => part.added?.functions ?? []));
      for (const name of ["settings__skill", "control__capability_list", "control__capability_mount",
        "control__capability_unmount"]) assert(tools.has(name), `First request missing ${name}`);
    }
    writeFileSync(file, JSON.stringify({ ...saved, slot, bound }));
  ' "$work/agent.json" "$@"
}

# $1 made the home with its own commands. Only a coordinator-owned agent can be
# resumed by this build. Rollback uses the same stopped home and the original CLI.
exercise_home() {
  local was="$1" at="$2" v="$3" agent="$4" sibling="$5" connection
  shift 5
  connection="$(fixture_connection "$was" "$at")"
  [ -n "$connection" ] || { echo "$v offered no MCP connection" >&2; exit 1; }
  "$was" call agents expose "{\"agent\":\"$agent\",\"connection\":\"$connection\",\"as\":\"fixture\"}" --home "$at" >/dev/null
  check_agent "$was" "$at" "$v" "$agent" "$connection" seed "$sibling" "$@"
  stop_app
  if [ -f "$at/programs/agents/agents.json" ]; then
    [ "$was" != "$agentorg" ] || { echo "This build wrote an executor registry" >&2; exit 1; }
    step "$v: refuse the executor-owned home without changing it"
    refuse_home "$at" "$agent"
  else
    [ -s "$at/programs/agent-state.db" ] || { echo "$v: missing coordinator database" >&2; exit 1; }
    step "$v: resume the coordinator-owned agent, its bindings and its conversation"
    start_on "$agentorg" "$at" "$work/up-$v.log" --port 0
    check_agent "$agentorg" "$at" "$v" "$agent" "$connection" resume "$sibling" "$@"
    cmp "$at/programs/management/skills/delegating/SKILL.md" "$work/delegating-now.md"
    stop_app
    [ "$was" != "$agentorg" ] || return 0
  fi
  step "$v: reopen with the original binary and check the conversation and bindings"
  start_version "$was" "$at" "$v" "$work/back-$v.log"
  check_agent "$was" "$at" "$v" "$agent" "$connection" rollback "$sibling" "$@"
  stop_app
}

start_version() {
  case "$3" in
    0.0.6 | 0.0.7 | 0.0.8 | 0.0.9) start_on "$1" "$2" "$4" ;;
    *) start_on "$1" "$2" "$4" --port 0 ;;
  esac
}

step "pack the cli"
tarball="$(node "$root/packages/app/scripts/pack.js" "$work/packs")"
tar -tzf "$tarball" | sed 's#^package/##' | awk -F/ '{ print ($2 == "node_modules" ? $1 "/" $2 "/" $3 "/" $4 : NF > 1 ? $1 "/" $2 : $1) }' | sort | uniq -c

step "install the one tarball into an empty folder"
mkdir "$work/install"
(cd "$work/install" && echo '{"private":true}' >package.json &&
  npm install --silent --no-audit --no-fund --cache "$work/cache" "$tarball")
agentorg="$work/install/node_modules/.bin/agentorg"
# The frontend inside it carries the licences of the packages it bundles, beside its notice.
for file in NOTICE dist/THIRD_PARTY_LICENSES.txt; do
  [ -s "$work/install/node_modules/@agentorg/cli/dist/node_modules/@agentorg/shell/$file" ] ||
    { echo "The cli's frontend has no $file" >&2; exit 1; }
done
# Beside the cli, the @agentorg packages from the registry are AgentComputer's SDK, at the version
# the cli names, and the published @agentorg/sdk it runs its connector on, at the version it names;
# every other one is inside the cli. Installed from its path, the tarball's dependencies are hoisted.
top="$(ls "$work/install/node_modules/@agentorg" | tr '\n' ' ')"
[ "$top" = "cli computer-sdk sdk " ] || { echo "Installed beside the cli: $top" >&2; exit 1; }
sdk="$(node -p 'require(process.argv[1]).version' "$work/install/node_modules/@agentorg/computer-sdk/package.json")"
pinned="$(node -p 'require(process.argv[1]).dependencies["@agentorg/computer-sdk"]' "$root/packages/app/package.json")"
[ "$sdk" = "$pinned" ] || { echo "AgentComputer's SDK is $sdk, not $pinned" >&2; exit 1; }
contracts="$(node -p 'require(process.argv[1]).version' "$work/install/node_modules/@agentorg/sdk/package.json")"
named="$(node -p 'require(process.argv[1]).dependencies["@agentorg/sdk"]' "$work/install/node_modules/@agentorg/computer-sdk/package.json")"
[ "$contracts" = "$named" ] || { echo "@agentorg/sdk is $contracts, not $named" >&2; exit 1; }
# AgentComputer's program is nowhere in the install.
found="$(find "$work/install/node_modules" -name agentcomputer.js)"
[ -z "$found" ] || { echo "The install holds AgentComputer's program: $found" >&2; exit 1; }
# Inside the cli, the workspace's packages, and no computer connector of its own: the one it runs
# is AgentComputer's.
inside="$(ls "$work/install/node_modules/@agentorg/cli/dist/node_modules/@agentorg" | tr '\n' ' ')"
[ "$inside" = "agent-provider coordinator gateway hub interfaces looper mac-install manager mcp memory person-cli sdk shell summary wire " ] ||
  { echo "Inside the cli: $inside" >&2; exit 1; }
echo "inside the cli: $inside"
"$agentorg" --version

step "install it globally, with a prefix of its own"
# A global install nests the cli's dependencies in its own folder: the packages inside the cli
# must find their own there.
global="$work/global"
npm install --global --silent --no-audit --no-fund --prefix "$global" --cache "$work/cache" \
  "$tarball"
"$global/bin/agentorg" --version

step "installed as the registry gives it, its dependencies are the lockfile's"
# npm keeps to a package's npm-shrinkwrap.json when the registry says the package has one, as it
# does once the package is published, but not for a tarball named by its path. So a stand-in
# registry gives the packed cli as the registry would, and sends every other request on to the
# real one.
cat >"$work/registry.mjs" <<'EOF'
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
const tarball = process.argv[2];
const bytes = readFileSync(tarball);
const read = (path) => execFileSync("tar", ["-xOzf", tarball, path], { encoding: "utf8" });
const manifest = JSON.parse(read("package/package.json"));
const files = execFileSync("tar", ["-tzf", tarball], { encoding: "utf8" }).split("\n");
const server = createServer((request, response) => {
  const { port } = server.address();
  if (decodeURIComponent(request.url.slice(1)) === manifest.name) {
    const version = {
      ...manifest,
      _hasShrinkwrap: files.includes("package/npm-shrinkwrap.json"),
      dist: {
        tarball: `http://127.0.0.1:${port}/cli.tgz`,
        integrity: `sha512-${createHash("sha512").update(bytes).digest("base64")}`,
      },
    };
    response.setHeader("content-type", "application/json");
    response.end(JSON.stringify({ name: manifest.name, versions: { [manifest.version]: version } }));
  } else if (request.url === "/cli.tgz") response.end(bytes);
  else response.writeHead(302, { location: `https://registry.npmjs.org${request.url}` }).end();
});
server.listen(0, "127.0.0.1", () => console.log(`http://127.0.0.1:${server.address().port}/`));
EOF
node "$work/registry.mjs" "$tarball" >"$work/registry.url" 2>&1 &
regpid=$!
for _ in $(seq 1 20); do
  [ -s "$work/registry.url" ] && break
  sleep 0.5
done
version="$(node -p 'require(process.argv[1]).version' "$root/packages/app/package.json")"
mkdir "$work/via-registry"
(cd "$work/via-registry" && echo '{"private":true}' >package.json &&
  npm install --silent --no-audit --no-fund --ignore-scripts --cache "$work/cache-registry" \
    --registry "$(head -1 "$work/registry.url")" --replace-registry-host=never "@agentorg/cli@$version")
kill -TERM "$regpid"
wait "$regpid" 2>/dev/null || true
regpid=""
# Each package of its shrinkwrap is installed at its version, inside the cli, and nothing else is;
# and each is the root lockfile's, at the same version and integrity.
node --input-type=module -e '
  import { existsSync, readdirSync, readFileSync } from "node:fs";
  import { join } from "node:path";
  const [cli, rootLock] = process.argv.slice(1);
  const wrap = JSON.parse(readFileSync(join(cli, "npm-shrinkwrap.json"), "utf8")).packages;
  const lock = JSON.parse(readFileSync(rootLock, "utf8")).packages;
  const wanted = Object.keys(wrap).filter(Boolean);
  for (const path of wanted) {
    const { version } = JSON.parse(readFileSync(join(cli, path, "package.json"), "utf8"));
    if (version !== wrap[path].version) throw new Error(`${path} is ${version}, not ${wrap[path].version}`);
    const tested = lock[`packages/app/${path}`] ?? lock[path];
    if (tested?.version !== version || tested?.integrity !== wrap[path].integrity)
      throw new Error(`${path}@${version} is not the root lockfile'"'"'s`);
  }
  const installed = [];
  const walk = (at) => {
    if (!existsSync(join(cli, at))) return;
    for (const name of readdirSync(join(cli, at)).filter((one) => !one.startsWith("."))) {
      const scoped = name.startsWith("@") ? readdirSync(join(cli, at, name)).map((one) => `${name}/${one}`) : [name];
      for (const one of scoped) {
        installed.push(`${at}/${one}`);
        walk(`${at}/${one}/node_modules`);
      }
    }
  };
  walk("node_modules");
  const extra = installed.filter((path) => !wrap[path]);
  if (extra.length || installed.length !== wanted.length)
    throw new Error(`Installed beside the shrinkwrap: ${extra.join(", ") || "fewer than it lists"}`);
  console.log(`${wanted.length} dependencies, each at the root lockfile'"'"'s version`);
' "$work/via-registry/node_modules/@agentorg/cli" "$root/package-lock.json"
top="$(ls "$work/via-registry/node_modules" | tr '\n' ' ')"
[ "$top" = "@agentorg " ] || { echo "Installed beside the cli: $top" >&2; exit 1; }

step "run agentorg --no-open on a fresh home"
home="$work/home"
HOME="$work/account" "$agentorg" --no-open --port 0 --home "$home" >"$work/app.log" 2>&1 &
pid=$!
echo "pid $pid"
url=""
for _ in $(seq 1 120); do
  url="$(sed -n 's/^AgentOrg at \(http[^,]*\),.*/\1/p' "$work/app.log")"
  [ -n "$url" ] && break
  kill -0 "$pid" 2>/dev/null || { cat "$work/app.log" >&2; exit 1; }
  sleep 0.5
done
[ -n "$url" ] || { echo "No address after 60 s" >&2; cat "$work/app.log" >&2; exit 1; }
echo "$url"

step "first run: placement, the local executor, ChatGPT, MCP, Computers and Management"
ready=""
for _ in $(seq 1 120); do
  if "$agentorg" actors --home "$home" >"$work/actors.json" 2>"$work/actors.err" &&
    node -e '
      const { actors } = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
      const up = (name) => actors.some((a) => a.name === name && a.connected);
      process.exit(["ChatGPT", "AgentOrg", "Executor", "Local", "Computers", "Management"].every(up) ? 0 : 1);
    ' "$work/actors.json"; then
    ready=1
    break
  fi
  kill -0 "$pid" 2>/dev/null || { cat "$work/app.log" >&2; exit 1; }
  sleep 0.5
done
node -e '
  const { actors } = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
  for (const a of actors) console.log(`${a.name}\t${a.state}\tconnected=${a.connected}`);
' "$work/actors.json" || cat "$work/actors.err"
[ -n "$ready" ] || { echo "Not all connected after 60 s" >&2; cat "$work/app.log" >&2; exit 1; }
# One Computers Actor, whose connector, AgentComputer's, runs inside the app: no process under the
# app is a connector's program.
node -e '
  const { actors } = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
  const computers = actors.filter((a) => a.name === "Computers");
  if (computers.length !== 1) { console.error(`${computers.length} Computers Actors`); process.exit(1); }
' "$work/actors.json"
ps -A -o pid=,ppid=,args= | node -e '
  const rows = require("fs").readFileSync(0, "utf8").trim().split("\n").map((line) => {
    const [, pid, ppid, args] = line.match(/^\s*(\d+)\s+(\d+)\s+(.*)$/) ?? [];
    return { pid, ppid, args };
  });
  const under = new Set([process.argv[1]]);
  for (let more = true; more; ) {
    more = false;
    for (const row of rows)
      if (under.has(row.ppid) && !under.has(row.pid)) more = Boolean(under.add(row.pid));
  }
  under.delete(process.argv[1]);
  const connectors = rows.filter((row) => under.has(row.pid) && /agentcomputer-connector|connector\/program\.js/.test(row.args));
  if (connectors.length) { console.error(connectors.map((row) => row.args).join("\n")); process.exit(1); }
  console.log(`One Computers Actor; ${under.size} processes under the app, none a connector`);
' "$pid"

step "first run: the Assistant, running, with the web, control and memory"
# No AgentOrg Mac is there to give it a computer: the app runs with an account folder of its own.
# Made at once where the machine has none, and after a few seconds' wait for it on a Mac.
assistant=""
for _ in $(seq 1 60); do
  if "$agentorg" call agents list --home "$home" >"$work/first.json" 2>/dev/null; then
    assistant="$(node -e '
      const { agents } = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
      const one = agents.find((a) => a.name === "Assistant" && a.status.state === "running");
      if (one) console.log(one.agent);
    ' "$work/first.json")"
    [ -n "$assistant" ] && break
  fi
  kill -0 "$pid" 2>/dev/null || { cat "$work/app.log" >&2; exit 1; }
  sleep 0.5
done
[ -n "$assistant" ] ||
  { echo "No first Assistant running after 30 s" >&2; cat "$work/first.json" "$work/app.log" >&2; exit 1; }
"$agentorg" call agents get "{\"agent\":\"$assistant\"}" --home "$home" | node -e '
  const { units } = JSON.parse(require("fs").readFileSync(0, "utf8"));
  const names = units.map((unit) => unit.unit).join(", ");
  if (names !== "web, control, memory") { console.error(`The first Assistant has ${names}`); process.exit(1); }
  console.log(`The first Assistant runs with ${names}`);
'

step "agentorg call agents create makes an Assistant, running"
# Management hears of its providers as first run exposes them: asked until it offers Assistant.
for _ in $(seq 1 60); do
  "$agentorg" call agents creatable --home "$home" >"$work/creatable.json" 2>/dev/null &&
    grep -Eq '"id": ?"assistant"' "$work/creatable.json" && break
  sleep 0.5
done
create="$(node -e '
  const { creatables: [one] } = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
  console.log(JSON.stringify({ stack: { base: { provider: one.provider, creatable: one.id }, units: [] }, name: "Scout" }));
' "$work/creatable.json")"
"$agentorg" call agents create "$create" --home "$home" >"$work/created.json"
"$agentorg" call agents list --home "$home" >"$work/agents.json"
node -e '
  const { agents } = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
  const scout = agents.find((a) => a.name === "Scout");
  if (scout?.status.state !== "running") { console.error(JSON.stringify(agents)); process.exit(1); }
  console.log(`Scout is ${scout.status.state}`);
' "$work/agents.json"
scout="$(node -e 'console.log(JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")).agent)' "$work/created.json")"

step "the gateway serves the shell and the sign-in page"
for path in / /app.js /app.css /signin /signin.js; do
  status="$(curl -s -o /dev/null -w '%{http_code}' "$url$path")"
  echo "$status $path"
  [ "$status" = 200 ] || exit 1
done

# The skill as this build's AgentOrg control gives it.
node --input-type=module -e '
  const { skillFile } = await import(process.argv[1]);
  process.stdout.write(skillFile("SKILL.md"));
' "$work/install/node_modules/@agentorg/cli/dist/node_modules/@agentorg/manager/dist/src/control.js" >"$work/delegating-now.md"
[ -s "$work/delegating-now.md" ] || { echo "This build gave no delegating skill" >&2; exit 1; }
exercise_home "$agentorg" "$home" current "$assistant" "$scout" control web
for file in hub.lock app.json url cli-token; do [ ! -e "$home/$file" ] || exit 1; done

step "the core alone serves the frontend alone, as a release keeps them"
core="$(node "$root/packages/app/scripts/pack.js" "$work/packs" --core)"
front="$(node "$root/packages/app/scripts/pack.js" "$work/packs" --frontend)"
mkdir "$work/core" "$work/front"
(cd "$work/core" && echo '{"private":true}' >package.json &&
  npm install --silent --no-audit --no-fund --cache "$work/cache" "$core")
tar -xzf "$front" -C "$work/front"
# The frontend carries its own licence, its notice, and the licences of the packages it bundles.
for file in LICENSE NOTICE THIRD_PARTY_LICENSES.txt; do
  [ -s "$work/front/frontend/$file" ] || { echo "The frontend tarball has no $file" >&2; exit 1; }
done
corebin="$work/core/node_modules/.bin/agentorg"
[ ! -e "$work/core/node_modules/@agentorg/cli/dist/node_modules/@agentorg/shell" ] ||
  { echo "The core alone carries the shell" >&2; exit 1; }
# Each path's status, served by the app the log names ($1), as "<status> <path>" lines.
statuses() {
  local at
  at="$(sed -n 's/^AgentOrg at \(http[^,]*\),.*/\1/p' "$1")"
  shift
  for path in "$@"; do echo "$(curl -s -o /dev/null -w '%{http_code}' "$at$path") $path"; done
}
# With none given, it starts, says so, and its own pages are all it serves.
start_on "$corebin" "$work/home-core" "$work/core.log" --port 0
grep -q '^No frontend: give one with --frontend DIR' "$work/core.log" ||
  { cat "$work/core.log" >&2; exit 1; }
[ "$(statuses "$work/core.log" / /app.js /signin /signin.js | tr '\n' ' ')" = "200 / 404 /app.js 200 /signin 200 /signin.js " ] ||
  { statuses "$work/core.log" / /app.js /signin /signin.js >&2; exit 1; }
stop_app
# Given the frontend of its release, it serves it.
start_on "$corebin" "$work/home-core" "$work/core.log" --port 0 --frontend "$work/front/frontend"
statuses "$work/core.log" / /app.js /app.css /signin /signin.js | tee "$work/served.txt"
! grep -qv '^200 ' "$work/served.txt" || exit 1
stop_app
# One that speaks another contract is refused, saying what goes together.
printf '{"version":"9.9.9","contract":2}' >"$work/front/frontend/frontend.json"
# Ended after 60 s if it does start, which fails the check below as well.
if perl -e 'alarm 60; exec @ARGV' "$corebin" --no-open --port 0 --home "$work/home-core" \
  --frontend "$work/front/frontend" >"$work/core.log" 2>&1; then
  echo "The core started on another contract's frontend" >&2
  exit 1
fi
grep -q 'speaks contract 2, and this core' "$work/core.log" || { cat "$work/core.log" >&2; exit 1; }

step "the global install's Hub starts and answers"
ghome="$work/ghome"
"$global/bin/agentorg" hub --home "$ghome" >"$work/hub.log" 2>&1 &
hubpid=$!
for _ in $(seq 1 120); do
  [ -s "$ghome/url" ] && break
  kill -0 "$hubpid" 2>/dev/null || { cat "$work/hub.log" >&2; exit 1; }
  sleep 0.5
done
[ -s "$ghome/url" ] || { echo "The global Hub wrote no address after 60 s" >&2; exit 1; }
"$global/bin/agentorg" call actors list --home "$ghome" >"$work/gactors.json"
kill -TERM "$hubpid"
wait "$hubpid" || true
hubpid=""

step "a bare Hub home with no agent registry can still start the full CLI"
mkdir -p "$ghome/programs/agents"
echo "kept" >"$ghome/programs/agents/unrelated"
start_on "$agentorg" "$ghome" "$work/bare.log" --port 0
for _ in $(seq 1 120); do
  "$agentorg" call placement list --home "$ghome" >"$work/placement.json" 2>/dev/null &&
    grep -Eq '"connected": ?true' "$work/placement.json" && break
  kill -0 "$pid" 2>/dev/null || break
  sleep 0.5
done
grep -Eq '"connected": ?true' "$work/placement.json"
stop_app
[ ! -e "$ghome/programs/agents/agents.json" ]
[ "$(cat "$ghome/programs/agents/unrelated")" = kept ]

step "a home the published 0.0.5 made: this build starts on it as on a fresh one"
old="$work/old"
mkdir "$old"
(cd "$old" && echo '{"private":true}' >package.json &&
  npm install --silent --no-audit --no-fund --cache "$work/cache" @agentorg/cli@0.0.5)
was="$old/node_modules/.bin/agentorg"
uphome="$work/uphome"
start_on "$was" "$uphome" "$work/old.log"
made="$(both_ready "$was" "$uphome")" ||
  { echo "0.0.5's first run didn't finish" >&2; cat "$work/old.log" >&2; exit 1; }
echo "0.0.5: $made"
"$was" actors --home "$uphome" >"$work/old-actors.json"
stop_app
[ ! -e "$uphome/programs/agents/agents.json" ]
start_on "$agentorg" "$uphome" "$work/up.log" --port 0
for _ in $(seq 1 120); do
  "$agentorg" call agents creatable --home "$uphome" >"$work/up-creatable.json" 2>/dev/null &&
    grep -Eq '"id": ?"assistant"' "$work/up-creatable.json" && break
  kill -0 "$pid" 2>/dev/null || { cat "$work/up.log" >&2; exit 1; }
  sleep 0.5
done
grep -Eq '"id": ?"assistant"' "$work/up-creatable.json" ||
  { echo "This build didn't start on the 0.0.5 home" >&2; cat "$work/up.log" >&2; exit 1; }
if grep -E "didn't work|Error" "$work/up.log"; then
  echo "This build reported a problem on the 0.0.5 home" >&2
  exit 1
fi
"$agentorg" actors --home "$uphome" >"$work/up-actors.json"
node -e '
  const fs = require("fs");
  const read = (f) => JSON.parse(fs.readFileSync(f, "utf8")).actors;
  const [before, after] = process.argv.slice(1).map(read);
  const old = before.filter((a) => a.name === "Installer" || a.name === "ChatGPT");
  if (old.length !== 2) { console.error("expected the old Actors"); process.exit(1); }
  for (const a of old) {
    const now = after.find((b) => b.actorId === a.actorId);
    if (now?.state !== "closed") { console.error(`${a.name} is ${now?.state ?? "removed"}`); process.exit(1); }
  }
  console.log(`${old.length} old Actors closed`);
' "$work/old-actors.json" "$work/up-actors.json"
create="$(node -e '
  const { creatables: [one] } = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
  console.log(JSON.stringify({ stack: { base: { provider: one.provider, creatable: one.id }, units: [] }, name: "Newcomer" }));
' "$work/up-creatable.json")"
"$agentorg" call agents create "$create" --home "$uphome" >/dev/null
echo "agents create works on the 0.0.5 home"
stop_app

step "AgentComputer's service runs beside the homes below"
# As a person runs it beside AgentOrg: the cli's own development dependency, with a folder of its
# own, and the headless shell Playwright installed as its browser, so no browser of the machine's
# is started. Each version below finds it there by AGENTCOMPUTER_DATA, as every one does.
computerdata="$work/computer-data"
service="$(node -e '
  const { createRequire } = require("module");
  const { dirname, join } = require("path");
  console.log(join(dirname(createRequire(process.argv[1]).resolve("@agentorg/computer")), "agentcomputer.js"));
' "$root/packages/app/package.json")"
browsers="${PLAYWRIGHT_BROWSERS_PATH:-$HOME/$([ "$(uname)" = Darwin ] && echo Library/Caches || echo .cache)/ms-playwright}"
shell="$(find "$browsers" -path '*chromium_headless_shell*' -type f \( -name chrome-headless-shell -o -name headless_shell \) | sort | tail -1)"
[ -n "$shell" ] || { echo "No headless shell under $browsers" >&2; exit 1; }
HOME="$work/account" node "$service" serve --listen 127.0.0.1:0 --data "$computerdata" \
  --browser-path "$shell" >"$work/service.log" 2>&1 &
servicepid=$!
for _ in $(seq 1 60); do
  [ -s "$computerdata/server.json" ] && break
  kill -0 "$servicepid" 2>/dev/null || { cat "$work/service.log" >&2; exit 1; }
  sleep 0.5
done
[ -s "$computerdata/server.json" ] || { echo "AgentComputer didn't start" >&2; cat "$work/service.log" >&2; exit 1; }
export AGENTCOMPUTER_DATA="$computerdata"
head -1 "$work/service.log"
# The image the service makes its computers from, pulled once here as its own Docker calls would:
# else the first home below to make a computer waits on fetching it inside its create, whose
# timeout is the published version's own. Its name is the service's default: the name the
# installed program holds, at the program's own version.
imagename="$(node -e '
  const named = [...require("fs").readFileSync(process.argv[1], "utf8").matchAll(/\bIMAGE = "([^"]+)"/g)];
  if (named.length === 1) console.log(named[0][1]);
' "$service")"
[ -n "$imagename" ] || { echo "AgentComputer's program names no image of its computers" >&2; exit 1; }
image="$imagename:$(node "$service" --version)"
pulling=$SECONDS
HOME="$work/account" docker pull --quiet "$image" >/dev/null ||
  { echo "Docker didn't pull $image, the image AgentComputer makes its computers from" >&2; exit 1; }
echo "Pulled $image in $((SECONDS - pulling)) s"

# The versions npm lists from 0.0.6 up to this build's own, oldest first. One published after
# this build's version is one it doesn't know.
published="$(npm view @agentorg/cli versions --json --cache "$work/cache")" ||
  { echo "npm didn't list the published versions of @agentorg/cli" >&2; exit 1; }
loop="$(node -e '
  const parts = (v) => v.split(".").map(Number);
  const order = (a, b) => parts(a).reduce((d, x, i) => d || x - parts(b)[i], 0);
  const loop = [].concat(JSON.parse(process.argv[1]))
    .filter((v) => /^\d+\.\d+\.\d+$/.test(v) && order(v, "0.0.6") >= 0 && order(v, process.argv[2]) <= 0)
    .sort(order);
  if (!loop.length) process.exit(1);
  console.log(loop.join(" "));
' "$published" "$version")" ||
  { echo "npm lists no version of @agentorg/cli from 0.0.6 to $version: $published" >&2; exit 1; }
echo "published from 0.0.6 to $version: $loop"
for v in $loop; do
  step "create a real agent and conversation with the published $v"
  oldv="$work/old-$v"
  mkdir "$oldv"
  (cd "$oldv" && echo '{"private":true}' >package.json &&
    npm install --silent --no-audit --no-fund --cache "$work/cache" "@agentorg/cli@$v")
  was="$oldv/node_modules/.bin/agentorg"
  homev="$work/home-$v"
  start_version "$was" "$homev" "$v" "$work/old-$v.log"

  # 0.0.6 predates units. Control arrived in 0.0.10. The computer service protocol
  # in 0.0.10 through 0.0.13 requires an isolation field no longer offered.
  control=control
  computer="computer web"
  case "$v" in
    0.0.6) control=""; computer="" ;;
    0.0.7 | 0.0.8 | 0.0.9) control="" ;;
    0.0.10 | 0.0.11 | 0.0.12 | 0.0.13) computer="" ;;
  esac
  ready=""
  echo '{"units":[]}' >"$work/units.json"
  for _ in $(seq 1 120); do
    if "$was" call agents creatable --home "$homev" >"$work/creatable.json" 2>/dev/null &&
      grep -Eq '"id": ?"assistant"' "$work/creatable.json" &&
      { [ "$v" = 0.0.6 ] || "$was" call agents units --home "$homev" >"$work/units.json" 2>/dev/null; } &&
      { [ -z "$control" ] || grep -Eq '"id": ?"control"' "$work/units.json"; } &&
      { [ -z "$computer" ] || grep -Eq '"id": ?"web"' "$work/units.json"; }; then
      ready=1
      break
    fi
    kill -0 "$pid" 2>/dev/null || break
    sleep 0.5
  done
  [ -n "$ready" ] || { echo "$v did not offer its Assistant and units" >&2; exit 1; }
  echo "[]" >"$work/computer.json"
  if [ -n "$computer" ]; then
    mkdir "$work/workspace-$v"
    computer_and_web "$work/units.json" "$work/workspace-$v" >"$work/computer.json"
  fi
  create="$(node -e '
    const read = f => JSON.parse(require("fs").readFileSync(f, "utf8"));
    const [folder, v, control] = process.argv.slice(1);
    const one = read(folder + "/creatable.json").creatables.find(c => c.id === "assistant");
    const base = { provider: one.provider, creatable: one.id };
    const units = read(folder + "/computer.json");
    if (control) {
      const unit = read(folder + "/units.json").units.find(u => u.id === control);
      const templates = unit.form.find(field => field.id === "templates").options;
      units.unshift({ provider: unit.provider, unit: control, values: { templates: [templates[0].value] } });
    }
    const input = v === "0.0.6" ? { ...base, answers: {} } : { stack: { base, units } };
    console.log(JSON.stringify({ ...input, name: "Elder" }));
  ' "$work" "$v" "$control")"
  elder="$("$was" call agents create "$create" --home "$homev" |
    node -e 'console.log(JSON.parse(require("fs").readFileSync(0, "utf8")).agent)')"
  record_computers
  # The words name individual required bindings.
  exercise_home "$was" "$homev" "$v" "$elder" "" $control $computer
done
echo "smoke passed"
