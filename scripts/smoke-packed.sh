#!/usr/bin/env bash
# The published package as a person gets it: @agentorg/cli packed, with the other @agentorg
# packages inside it (dist/node_modules), installed from its tarball into an empty folder with a
# cache of its own, and globally with a prefix of its own. Then `agentorg` runs on a fresh home:
# first run must make ChatGPT, the providers and management, all connected, and the first
# Assistant, running, with the web, control and memory and no computer, since no AgentOrg Mac is
# there to give it one; an agent must be made with `agentorg call agents create`; and the gateway
# must serve the shell and the sign-in page.
# The app runs one Computers Actor, AgentComputer's connector, inside it.
# Last, this build must start on a home each published version made, AgentComputer's service
# running beside it:
# - 0.0.5: its old Actors closed, and `agents create` working;
# - 0.0.6: a connection that must still answer, and an agent whose conversation must be the
#   person's;
# - 0.0.7, 0.0.8 and 0.0.9: an agent that must still run, bound as it was (to its model, a
#   connection's tools, its computer and the web among others), whose two chats must become one
#   conversation with the person, the one last written in, which takes a message;
# - each version npm lists from 0.0.10 up to this build's own: an agent with an AgentOrg control
#   unit, and from 0.0.14 a computer and the web, that must still run, bound as it was, whose
#   conversation takes a message as soon as the agent is back, whose first request offers
#   management's skill tool and control's three, and whose unit's skill is this build's;
# and the newest of those must start again on its home as this build left it, its agent bound
# as this build bound it.
# Bound as it was, but that this build gives an agent, at the slot its settings were bound at,
# management's skill tools in their place, and takes off the agents@1 that 0.0.39 to 0.0.41 gave
# an agent with a control unit beside its tools: its control is those tools now.
# Once a version is published, it joins the last loop by itself, as npm lists it (not in the change
# that releases it: the registry has it only after its tag). A version that takes other commands,
# or on whose home more is asked of this build, gets a section of its own instead, and the loop
# ends before it. A section makes, with that version's own commands, what the version let a person
# keep, then starts this build on that home and uses it.
# Run after `npm run build`.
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
  wait "$pid" || true
  pid=""
}
# The person's slot for a chat, asked of `agentorg` ($1) on a home ($2); empty if there is none.
chat_slot() {
  "$1" call bindings list '{"actor":"person"}' --home "$2" 2>/dev/null |
    node -e '
      const { bindings } = JSON.parse(require("fs").readFileSync(0, "utf8"));
      console.log(bindings.find((b) => b.export === "chat")?.slot ?? "");
    '
}

# What an agent ($3, its id) is bound to, asked of `agentorg` ($1) on a home ($2): a line for each
# of its slots, with the interface, the Actor and the export it reaches, sorted.
agent_bindings() {
  "$1" call bindings list "{\"actor\":\"$3\"}" --home "$2" |
    node -e '
      const { bindings } = JSON.parse(require("fs").readFileSync(0, "utf8"));
      const own = bindings.filter((b) => b.consumer === process.argv[1]);
      const line = (b) => `${b.slot} ${b.interface} ${b.provider} ${b.export}`;
      console.log(own.map(line).sort().join("\n"));
    ' "$3"
}
# What an agent bound as $1 says is bound on this build: at its settings slot, management's skill
# tools in place of its settings, and no agents@1 beside a control unit's tools, where the version
# had bound it.
bound_now() {
  sed -E -e 's/^settings agent\.settings@[12] ([^ ]+) settings$/settings tools@1 \1 skillTools/' \
    -e '/^agents agents@1 [^ ]+ agents$/d' "$1" | LC_ALL=C sort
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

# Whether the Actors that an agent's slots, named after the first three arguments, reach are
# connected now: by its bindings as agent_bindings writes them ($3), asked of `agentorg` ($1) on a
# home ($2).
reached() {
  "$1" actors --home "$2" 2>/dev/null | node -e '
    const { readFileSync } = require("fs");
    const { actors } = JSON.parse(readFileSync(0, "utf8"));
    const bound = readFileSync(process.argv[1], "utf8").trim().split("\n").map((line) => line.split(" "));
    const up = (slot) => {
      const provider = bound.find(([name]) => name === slot)?.[2];
      return actors.some((a) => a.actorId === provider && a.connected);
    };
    process.exit(process.argv.slice(2).every(up) ? 0 : 1);
  ' "$3" "${@:4}"
}
# The same, waited for while the app runs, a minute at most.
wait_reached() {
  for _ in $(seq 1 120); do
    reached "$@" && return 0
    kill -0 "$pid" 2>/dev/null || return 1
    sleep 0.5
  done
  return 1
}

# A call on the person's agents slot by this build ($1) on a home an older version ($3) made
# ($2), the method and its input after them; its answer is printed. As this build starts there,
# the person joins first and management last: until management joins, the Hub holds the older
# version's agents@1 for it, and refuses the call as at another version. Asked again while that
# is the answer and Management isn't connected, a minute at most; that answer once Management is
# connected, or any other error, fails at once.
agents_call() {
  local connected="" end=$((SECONDS + 60))
  until "$1" call agents "${@:4}" --home "$2" >"$work/agents-call.json" 2>"$work/agents-call.err"; do
    if ! grep -q '^Refused (version_mismatch): ' "$work/agents-call.err"; then
      cat "$work/agents-call.err" >&2
      return 1
    elif [ -n "$connected" ]; then
      echo "agents $4 on the $3 home: refused as at another version, Management connected" >&2
      cat "$work/agents-call.err" >&2
      return 1
    elif [ "$SECONDS" -ge "$end" ]; then
      echo "agents $4 on the $3 home: still refused as at another version after a minute," \
        "Management not connected" >&2
      cat "$work/agents-call.err" >&2
      return 1
    fi
    if "$1" actors --home "$2" 2>/dev/null | node -e '
      const { actors } = JSON.parse(require("fs").readFileSync(0, "utf8"));
      process.exit(actors.some((a) => a.name === "Management" && a.connected) ? 0 : 1);
    '; then connected=1; else sleep 0.5; fi
  done
  cat "$work/agents-call.json"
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
[ "$inside" = "gateway hub interfaces looper manager mcp memory sdk shell summary wire " ] ||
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

step "first run: ChatGPT, both providers and management, connected"
ready=""
for _ in $(seq 1 120); do
  if "$agentorg" actors --home "$home" >"$work/actors.json" 2>"$work/actors.err" &&
    node -e '
      const { actors } = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
      const up = (name) => actors.some((a) => a.name === name && a.connected);
      process.exit(["ChatGPT", "AgentOrg", "Local", "Computers", "Management"].every(up) ? 0 : 1);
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

step "the gateway serves the shell and the sign-in page"
for path in / /app.js /app.css /signin /signin.js; do
  status="$(curl -s -o /dev/null -w '%{http_code}' "$url$path")"
  echo "$status $path"
  [ "$status" = 200 ] || exit 1
done

step "stop by pid"
kill -TERM "$pid"
wait "$pid" || true
pid=""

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

step "a home the published 0.0.6 made: its connection and its agent's conversation work on this build"
old6="$work/old6"
mkdir "$old6"
(cd "$old6" && echo '{"private":true}' >package.json &&
  npm install --silent --no-audit --no-fund --cache "$work/cache" @agentorg/cli@0.0.6)
was="$old6/node_modules/.bin/agentorg"
home6="$work/home6"
start_on "$was" "$home6" "$work/old6.log"
connection="$(fixture_connection "$was" "$home6")"
[ -n "$connection" ] ||
  { echo "0.0.6 offered no way to connect" >&2; cat "$work/old6.log" >&2; exit 1; }
# Whether the connection answers with its tools, asked of `agentorg` ($1) on the 0.0.6 home.
answers() {
  "$1" call connections get "{\"connection\":\"$connection\"}" --home "$home6" 2>/dev/null |
    node -e '
      const { status } = JSON.parse(require("fs").readFileSync(0, "utf8"));
      process.exit(status.state === "connected" && status.tools.length > 0 ? 0 : 1);
    '
}
wait_answers() {
  for _ in $(seq 1 120); do
    answers "$1" && return 0
    kill -0 "$pid" 2>/dev/null || return 1
    sleep 0.5
  done
  return 1
}
wait_answers "$was" || { echo "0.0.6's connection never answered" >&2; cat "$work/old6.log" >&2; exit 1; }
# An agent with something said to it, as 0.0.6 kept it: one conversation, reached at one slot.
for _ in $(seq 1 60); do
  "$was" call agents creatable --home "$home6" >"$work/creatable6.json" 2>/dev/null &&
    grep -Eq '"id": ?"assistant"' "$work/creatable6.json" && break
  sleep 0.5
done
grep -Eq '"id": ?"assistant"' "$work/creatable6.json" ||
  { echo "0.0.6 offered no Assistant" >&2; cat "$work/old6.log" >&2; exit 1; }
create="$(node -e '
  const { creatables: [one] } = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
  console.log(JSON.stringify({ provider: one.provider, creatable: one.id, name: "Elder", answers: {} }));
' "$work/creatable6.json")"
"$was" call agents create "$create" --home "$home6" >/dev/null
slot="$(chat_slot "$was" "$home6")"
[ -n "$slot" ] || { echo "0.0.6 gave the person no chat" >&2; exit 1; }
"$was" call "$slot" send '{"text":"Said on 0.0.6."}' --home "$home6" >/dev/null
stop_app
start_on "$agentorg" "$home6" "$work/up6.log" --port 0
# Its chats changed shape since 0.0.6: the person's reach to them must answer, at the slot it had,
# with the conversation as the person's. The slot keeps its name while the agent is away, so the
# name alone doesn't say the reach works: its conversations must answer.
for _ in $(seq 1 120); do
  [ "$(chat_slot "$agentorg" "$home6")" = "$slot" ] &&
    "$agentorg" call "$slot" list --home "$home6" >"$work/chats6.json" 2>/dev/null && break
  kill -0 "$pid" 2>/dev/null || { cat "$work/up6.log" >&2; exit 1; }
  sleep 0.5
done
[ -s "$work/chats6.json" ] ||
  { echo "The person lost the 0.0.6 agent's chat on this build" >&2; cat "$work/up6.log" >&2; exit 1; }
<"$work/chats6.json" \
  node -e '
    const { conversations } = JSON.parse(require("fs").readFileSync(0, "utf8"));
    const [one] = conversations;
    if (conversations.length !== 1 || one.with !== "person" || one.latest?.text !== "Said on 0.0.6.") {
      console.error(JSON.stringify(conversations));
      process.exit(1);
    }
    console.log(`0.0.6'"'"'s conversation is the person'"'"'s, its latest "${one.latest.text}"`);
  '
wait_answers "$agentorg" ||
  { echo "0.0.6's connection doesn't work on this build" >&2; cat "$work/up6.log" >&2; exit 1; }
"$agentorg" call connections remove "{\"connection\":\"$connection\"}" --home "$home6" >/dev/null
"$agentorg" call connections list --home "$home6" | grep -q "$connection" &&
  { echo "The connection is still there" >&2; exit 1; }
echo "0.0.6's connection works here and is removed"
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
# The image the service makes its computers from, as it names it by default: the name the
# installed program holds, at the program's own version.
imagename="$(node -e '
  const named = [...require("fs").readFileSync(process.argv[1], "utf8").matchAll(/\bIMAGE = "([^"]+)"/g)];
  if (named.length === 1) console.log(named[0][1]);
' "$service")"
image="$imagename:$(node "$service" --version)"
if [ -n "$imagename" ]; then
  echo "The service makes its computers from $image"
else
  echo "The installed program names no image"
fi
# Whether that image is on this machine, as the service's own Docker calls see it.
image_here() {
  [ -n "$imagename" ] || { echo unknown; return; }
  HOME="$work/account" docker image inspect "$image" >/dev/null 2>&1 && echo present || echo absent
}

# 0.0.7, 0.0.8 and 0.0.9 take the same commands to make an agent, two chats and a connection
# exposed to the agent, and the same is
# asked of this build on each home, so they share this section. A later version joins the list
# only while both hold; one whose commands differ gets its own section after the loop. A published version
# never changes, so one leaves the list only when this build must do something different with its
# home. The homes differ: with no sign-in a 0.0.7 chat is its own work, whose turn failed; a 0.0.8
# or 0.0.9 chat's message waits for the main loop under a mark, and this build puts the next
# message there to the main loop with it. Their work records, and messages that name their work,
# are written only after a model answers, so no home here has them.
for v in 0.0.7 0.0.8 0.0.9; do
  step "a home the published $v made: its agent runs, bound as it was, and its chats are read on this build, the older one added to"
  began=$SECONDS
  echo "Before the $v home, the image is $(image_here)"
  oldv="$work/old-$v"
  mkdir "$oldv"
  (cd "$oldv" && echo '{"private":true}' >package.json &&
    npm install --silent --no-audit --no-fund --cache "$work/cache" "@agentorg/cli@$v")
  was="$oldv/node_modules/.bin/agentorg"
  homev="$work/home-$v"
  start_on "$was" "$homev" "$work/old-$v.log"
  # Management hears of the Computers Actor as the version's first run exposes it to management.
  for _ in $(seq 1 120); do
    "$was" call agents creatable --home "$homev" >"$work/creatable-$v.json" 2>/dev/null &&
      grep -Eq '"id": ?"assistant"' "$work/creatable-$v.json" &&
      "$was" call agents units --home "$homev" >"$work/units-$v.json" 2>/dev/null &&
      grep -Eq '"id": ?"web"' "$work/units-$v.json" && break
    kill -0 "$pid" 2>/dev/null || { cat "$work/old-$v.log" >&2; exit 1; }
    sleep 0.5
  done
  grep -Eq '"id": ?"assistant"' "$work/creatable-$v.json" ||
    { echo "$v offered no Assistant" >&2; cat "$work/old-$v.log" >&2; exit 1; }
  mkdir "$work/workspace-$v"
  computer_and_web "$work/units-$v.json" "$work/workspace-$v" >"$work/computer-$v.json" ||
    { echo "$v offered no computer and web" >&2; cat "$work/units-$v.json" >&2; exit 1; }
  create="$(node -e '
    const read = (f) => JSON.parse(require("fs").readFileSync(f, "utf8"));
    const { creatables: [one] } = read(process.argv[1]);
    console.log(JSON.stringify({ stack: { base: { provider: one.provider, creatable: one.id }, units: read(process.argv[2]) }, name: "Elder" }));
  ' "$work/creatable-$v.json" "$work/computer-$v.json")"
  asked=$SECONDS
  made=0
  "$was" call agents create "$create" --home "$homev" >/dev/null || made=$?
  pulled="$(grep '^Pulling ' "$work/service.log" | paste -sd ';' - || true)"
  echo "The $v home's agents create took $((SECONDS - asked)) s, its step $((SECONDS - began)) s so far; the service has said: ${pulled:-no Pulling line}"
  [ "$made" = 0 ] ||
    { echo "$v made no agent with a computer and the web" >&2; cat "$work/old-$v.log" >&2; exit 1; }
  record_computers
  slot="$(chat_slot "$was" "$homev")"
  [ -n "$slot" ] || { echo "$v gave the person no chat" >&2; exit 1; }
  # The person has the slot as the agent is made; its chats answer once the agent has joined.
  answered=""
  for _ in $(seq 1 60); do
    "$was" call "$slot" list --home "$homev" >/dev/null 2>&1 && { answered=1; break; }
    kill -0 "$pid" 2>/dev/null || break
    sleep 0.5
  done
  [ -n "$answered" ] || { echo "$v's chats never answered" >&2; cat "$work/old-$v.log" >&2; exit 1; }
  # Two chats, as the version kept them: with no sign-in each holds its message and no answer.
  # The id of the chat a message ($1) starts on the version.
  started() {
    "$was" call "$slot" send "{\"text\":\"$1\"}" --home "$homev" |
      node -e '
        const { chat } = JSON.parse(require("fs").readFileSync(0, "utf8"));
        if (!chat) process.exit(1);
        console.log(chat);
      '
  }
  started "Said on $v." >/dev/null || { echo "$v started no chat" >&2; exit 1; }
  started "A second chat." >/dev/null || { echo "$v started no second chat" >&2; exit 1; }
  # A connection of the person's, exposed to the agent as tools: the agent must keep it on this
  # build, with what it was bound to as it was made.
  connection="$(fixture_connection "$was" "$homev")"
  [ -n "$connection" ] ||
    { echo "$v offered no way to connect" >&2; cat "$work/old-$v.log" >&2; exit 1; }
  elder="$("$was" call agents list --home "$homev" | node -e '
    const { agents } = JSON.parse(require("fs").readFileSync(0, "utf8"));
    console.log(agents.find((a) => a.name === "Elder")?.agent ?? "");
  ')"
  "$was" call agents expose "{\"agent\":\"$elder\",\"connection\":\"$connection\",\"as\":\"fixture\"}" --home "$homev" >/dev/null ||
    { echo "$v exposed no connection to its agent" >&2; cat "$work/old-$v.log" >&2; exit 1; }
  agent_bindings "$was" "$homev" "$elder" >"$work/bound-$v.txt" ||
    { echo "$v didn't say what its agent is bound to" >&2; cat "$work/old-$v.log" >&2; exit 1; }
  for bound in model fixture computer web; do
    grep -q "^$bound " "$work/bound-$v.txt" ||
      { echo "$v bound its agent to no $bound" >&2; cat "$work/bound-$v.txt" >&2; exit 1; }
  done
  stop_app
  start_on "$agentorg" "$homev" "$work/up-$v.log" --port 0
  # The person keeps the slot across the change of the chat interface: its conversations answer
  # once the agent is back.
  for _ in $(seq 1 120); do
    [ "$(chat_slot "$agentorg" "$homev")" = "$slot" ] &&
      "$agentorg" call "$slot" list --home "$homev" >"$work/chats-$v.json" 2>/dev/null && break
    kill -0 "$pid" 2>/dev/null || { cat "$work/up-$v.log" >&2; exit 1; }
    sleep 0.5
  done
  [ -s "$work/chats-$v.json" ] ||
    { echo "The person lost the $v agent's chats on this build" >&2; cat "$work/up-$v.log" >&2; exit 1; }
  # The chat last written in is the person's one conversation, which takes a message after what
  # the version kept there; the other chat is gone.
  "$agentorg" call "$slot" send '{"text":"And on this build."}' --home "$homev" >/dev/null
  "$agentorg" call "$slot" history '{}' --home "$homev" >"$work/history-$v.json"
  agents_call "$agentorg" "$homev" "$v" list >"$work/agents-$v.json" ||
    { cat "$work/up-$v.log" >&2; exit 1; }
  node -e '
    const read = (f) => JSON.parse(require("fs").readFileSync(f, "utf8"));
    const got = {
      agent: read(process.argv[3]).agents.find((a) => a.name === "Elder")?.status.state,
      with: read(process.argv[1]).conversations.map((one) => one.with),
      said: read(process.argv[2]).messages.filter((m) => m.role === "user").map((m) => m.text),
    };
    const want = {
      agent: "running",
      with: ["person"],
      said: ["A second chat.", "And on this build."],
    };
    if (JSON.stringify(got) !== JSON.stringify(want)) {
      console.error(JSON.stringify(got));
      process.exit(1);
    }
    console.log(`${process.argv[4]}'"'"'s agent is ${got.agent}, its chat last written in is the person'"'"'s conversation and took a message`);
  ' "$work/chats-$v.json" "$work/history-$v.json" "$work/agents-$v.json" "$v" ||
    { echo "This build lost something of the $v home" >&2; cat "$work/up-$v.log" >&2; exit 1; }
  # The agent is bound exactly as it was: to its model, its tools, and the rest.
  agent_bindings "$agentorg" "$homev" "$elder" >"$work/bound-$v-now.txt" ||
    { echo "This build didn't say what the $v agent is bound to" >&2; cat "$work/up-$v.log" >&2; exit 1; }
  bound_now "$work/bound-$v.txt" >"$work/bound-$v-want.txt"
  diff "$work/bound-$v-want.txt" "$work/bound-$v-now.txt" ||
    { echo "The $v agent is not bound on this build as it was" >&2; cat "$work/up-$v.log" >&2; exit 1; }
  echo "$v's agent is bound as it was:"
  cat "$work/bound-$v-now.txt"
  # This build's connector joins the Hub again as what its computer and web reach.
  wait_reached "$agentorg" "$homev" "$work/bound-$v-now.txt" computer web ||
    { echo "This build didn't connect the $v agent's computer and web" >&2; cat "$work/up-$v.log" >&2; exit 1; }
  if grep -E "didn't work|Error" "$work/up-$v.log"; then
    echo "This build reported a problem on the $v home" >&2
    exit 1
  fi
  stop_app
done

# 0.0.10 and the versions after it keep one conversation with each agent where those before them
# kept chats, and take the same commands, so they share this section. Each agent has an AgentOrg
# control unit, whose skill the version copied into the home: this build brings it up to date at
# its first start, if it isn't already. From 0.0.14 on, each also has a computer and the web, from the
# Computers Actor, which must stay bound on this build and connect again.
# The skill as this build's AgentOrg control gives it.
node --input-type=module -e '
  const { skillFile } = await import(process.argv[1]);
  process.stdout.write(skillFile("SKILL.md"));
' "$work/install/node_modules/@agentorg/cli/dist/node_modules/@agentorg/manager/dist/src/control.js" >"$work/delegating-now.md"
[ -s "$work/delegating-now.md" ] || { echo "This build gave no delegating skill" >&2; exit 1; }
# The versions npm lists from 0.0.10 up to this build's own, oldest first. One published after
# this build's version is one it doesn't know.
published="$(npm view @agentorg/cli versions --json --cache "$work/cache")" ||
  { echo "npm didn't list the published versions of @agentorg/cli" >&2; exit 1; }
loop="$(node -e '
  const parts = (v) => v.split(".").map(Number);
  const order = (a, b) => parts(a).reduce((d, x, i) => d || x - parts(b)[i], 0);
  const loop = [].concat(JSON.parse(process.argv[1]))
    .filter((v) => /^\d+\.\d+\.\d+$/.test(v) && order(v, "0.0.10") >= 0 && order(v, process.argv[2]) <= 0)
    .sort(order);
  if (!loop.length) process.exit(1);
  console.log(loop.join(" "));
' "$published" "$version")" ||
  { echo "npm lists no version of @agentorg/cli from 0.0.10 to $version: $published" >&2; exit 1; }
echo "published from 0.0.10 to $version: $loop"
for v in $loop; do
  step "a home the published $v made: its agent runs, bound as it was, its conversation takes a message, and its unit's skill is this build's"
  oldv="$work/old-$v"
  mkdir "$oldv"
  (cd "$oldv" && echo '{"private":true}' >package.json &&
    npm install --silent --no-audit --no-fund --cache "$work/cache" "@agentorg/cli@$v")
  was="$oldv/node_modules/.bin/agentorg"
  homev="$work/home-$v"
  start_on "$was" "$homev" "$work/old-$v.log" --port 0
  for _ in $(seq 1 120); do
    "$was" call agents creatable --home "$homev" >"$work/creatable-$v.json" 2>/dev/null &&
      grep -Eq '"id": ?"assistant"' "$work/creatable-$v.json" &&
      "$was" call agents units --home "$homev" >"$work/units-$v.json" 2>/dev/null &&
      grep -Eq '"id": ?"control"' "$work/units-$v.json" &&
      grep -Eq '"id": ?"web"' "$work/units-$v.json" && break
    kill -0 "$pid" 2>/dev/null || { cat "$work/old-$v.log" >&2; exit 1; }
    sleep 0.5
  done
  grep -Eq '"id": ?"control"' "$work/units-$v.json" ||
    { echo "$v offered no AgentOrg control" >&2; cat "$work/old-$v.log" >&2; exit 1; }
  # 0.0.10 to 0.0.13 take a service on this machine only once it says how it isolates its
  # computers, which AgentComputer's service no longer says: they make no computer here, and their
  # agents have neither unit.
  echo "[]" >"$work/computer-$v.json"
  case "$v" in
    0.0.10 | 0.0.11 | 0.0.12 | 0.0.13) withcomputer="" ;;
    *)
      withcomputer="computer web"
      mkdir "$work/workspace-$v"
      computer_and_web "$work/units-$v.json" "$work/workspace-$v" >"$work/computer-$v.json" ||
        { echo "$v offered no computer and web" >&2; cat "$work/units-$v.json" >&2; exit 1; }
      ;;
  esac
  create="$(node -e '
    const read = (f) => JSON.parse(require("fs").readFileSync(f, "utf8"));
    const { creatables: [one] } = read(process.argv[1]);
    const control = read(process.argv[2]).units.find((unit) => unit.id === "control");
    const templates = control.form.find((field) => field.id === "templates").options;
    console.log(JSON.stringify({
      stack: {
        base: { provider: one.provider, creatable: one.id },
        units: [
          { provider: control.provider, unit: "control", values: { templates: [templates[0].value] } },
          ...read(process.argv[3]),
        ],
      },
      name: "Elder",
    }));
  ' "$work/creatable-$v.json" "$work/units-$v.json" "$work/computer-$v.json")"
  "$was" call agents create "$create" --home "$homev" >/dev/null ||
    { echo "$v made no agent with AgentOrg control${withcomputer:+, a computer and the web}" >&2; cat "$work/old-$v.log" >&2; exit 1; }
  record_computers
  # The skill as the home keeps it: it must be this build's text once this build has started.
  skill="$homev/programs/management/skills/delegating/SKILL.md"
  [ -f "$skill" ] || { echo "$v copied no delegating skill" >&2; cat "$work/old-$v.log" >&2; exit 1; }
  # A version's copy is already this build's text when the skill hasn't changed since it.
  had=""
  cmp -s "$skill" "$work/delegating-now.md" && had=1
  slot="$(chat_slot "$was" "$homev")"
  [ -n "$slot" ] || { echo "$v gave the person no conversation" >&2; exit 1; }
  # Its conversation answers once the agent has joined; then one message is said in it.
  answered=""
  for _ in $(seq 1 60); do
    "$was" call "$slot" history '{}' --home "$homev" >/dev/null 2>&1 && { answered=1; break; }
    kill -0 "$pid" 2>/dev/null || break
    sleep 0.5
  done
  [ -n "$answered" ] || { echo "$v's conversation never answered" >&2; cat "$work/old-$v.log" >&2; exit 1; }
  "$was" call "$slot" send "{\"text\":\"Said on $v.\"}" --home "$homev" >/dev/null ||
    { echo "$v's conversation took no message" >&2; cat "$work/old-$v.log" >&2; exit 1; }
  connection="$(fixture_connection "$was" "$homev")"
  [ -n "$connection" ] || { echo "$v offered no way to connect" >&2; cat "$work/old-$v.log" >&2; exit 1; }
  elder="$("$was" call agents list --home "$homev" | node -e '
    const { agents } = JSON.parse(require("fs").readFileSync(0, "utf8"));
    console.log(agents.find((a) => a.name === "Elder")?.agent ?? "");
  ')"
  "$was" call agents expose "{\"agent\":\"$elder\",\"connection\":\"$connection\",\"as\":\"fixture\"}" --home "$homev" >/dev/null ||
    { echo "$v exposed no connection to its agent" >&2; cat "$work/old-$v.log" >&2; exit 1; }
  agent_bindings "$was" "$homev" "$elder" >"$work/bound-$v.txt" ||
    { echo "$v didn't say what its agent is bound to" >&2; cat "$work/old-$v.log" >&2; exit 1; }
  for bound in model fixture control $withcomputer; do
    grep -q "^$bound " "$work/bound-$v.txt" ||
      { echo "$v bound its agent to no $bound" >&2; cat "$work/bound-$v.txt" >&2; exit 1; }
  done
  stop_app
  start_on "$agentorg" "$homev" "$work/up-$v.log" --port 0
  # The person keeps the conversation's slot, which takes a message as soon as the agent is back:
  # the first message this build's agent hears.
  back=""
  for _ in $(seq 1 300); do
    [ "$(chat_slot "$agentorg" "$homev")" = "$slot" ] &&
      "$agentorg" call "$slot" send '{"text":"And on this build."}' --home "$homev" >/dev/null 2>&1 &&
      { back=1; break; }
    kill -0 "$pid" 2>/dev/null || { cat "$work/up-$v.log" >&2; exit 1; }
    sleep 0.2
  done
  [ -n "$back" ] ||
    { echo "The person lost the $v agent's conversation on this build" >&2; cat "$work/up-$v.log" >&2; exit 1; }
  # Its turn's request, the first on this build, offers management's skill tool and control's three.
  # No model is signed in here, so the turn ends there: what its request offered is what the parts
  # of the agent say they added to its latest request, read once the turn has ended.
  for _ in $(seq 1 60); do
    "$agentorg" call "$slot" state '{}' --home "$homev" 2>/dev/null |
      node -e 'process.exit(JSON.parse(require("fs").readFileSync(0, "utf8")).state === "idle" ? 0 : 1)' &&
      break
    sleep 0.5
  done
  agents_call "$agentorg" "$homev" "$v" get "{\"agent\":\"$elder\"}" >"$work/get-$v.json" ||
    { cat "$work/up-$v.log" >&2; exit 1; }
  node -e '
    const { composition = [] } = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
    const offered = new Set(composition.flatMap((part) => part.added?.functions ?? []));
    const missing = [
      "settings__skill",
      "control__capability_list",
      "control__capability_mount",
      "control__capability_unmount",
    ].filter((name) => !offered.has(name));
    if (missing.length) {
      console.error(`Its first request on this build offered no ${missing.join(", ")}`);
      process.exit(1);
    }
    console.log(`${process.argv[2]}'"'"'s agent was offered management'"'"'s skill and control tools at its first request`);
  ' "$work/get-$v.json" "$v" ||
    { cat "$work/get-$v.json" >&2; cat "$work/up-$v.log" >&2; exit 1; }
  # The skill is brought up to date as management starts, beside the agent coming back.
  for _ in $(seq 1 60); do
    cmp -s "$skill" "$work/delegating-now.md" && break
    sleep 0.5
  done
  cmp -s "$skill" "$work/delegating-now.md" ||
    { echo "This build didn't bring $v's delegating skill up to date" >&2; cat "$work/up-$v.log" >&2; exit 1; }
  if [ -n "$had" ]; then
    echo "$v's delegating skill was this build's already, and still is"
  else
    echo "This build brought $v's delegating skill up to date"
  fi
  "$agentorg" call "$slot" history '{}' --home "$homev" >"$work/history-$v.json"
  "$agentorg" call agents list --home "$homev" >"$work/agents-$v.json"
  node -e '
    const read = (f) => JSON.parse(require("fs").readFileSync(f, "utf8"));
    const got = {
      agent: read(process.argv[2]).agents.find((a) => a.name === "Elder")?.status.state,
      said: read(process.argv[1]).messages.filter((m) => m.role === "user").map((m) => m.text),
    };
    const want = { agent: "running", said: [`Said on ${process.argv[3]}.`, "And on this build."] };
    if (JSON.stringify(got) !== JSON.stringify(want)) {
      console.error(JSON.stringify(got));
      process.exit(1);
    }
    console.log(`${process.argv[3]}'"'"'s agent is ${got.agent}, and its conversation took a message`);
  ' "$work/history-$v.json" "$work/agents-$v.json" "$v" ||
    { echo "This build lost something of the $v home" >&2; cat "$work/up-$v.log" >&2; exit 1; }
  agent_bindings "$agentorg" "$homev" "$elder" >"$work/bound-$v-now.txt" ||
    { echo "This build didn't say what the $v agent is bound to" >&2; cat "$work/up-$v.log" >&2; exit 1; }
  bound_now "$work/bound-$v.txt" >"$work/bound-$v-want.txt"
  diff "$work/bound-$v-want.txt" "$work/bound-$v-now.txt" ||
    { echo "The $v agent is not bound on this build as it was" >&2; cat "$work/up-$v.log" >&2; exit 1; }
  echo "$v's agent is bound as it was:"
  cat "$work/bound-$v-now.txt"
  [ -z "$withcomputer" ] || wait_reached "$agentorg" "$homev" "$work/bound-$v-now.txt" computer web ||
    { echo "This build didn't connect the $v agent's computer and web" >&2; cat "$work/up-$v.log" >&2; exit 1; }
  if grep -E "didn't work|Error" "$work/up-$v.log"; then
    echo "This build reported a problem on the $v home" >&2
    exit 1
  fi
  stop_app
done

# The last of the loop is the newest version's home, as this build left it. Going back is npm
# alone: that published version starts on it, and its agent keeps its computer and web as this
# build bound them.
step "back to the published $v on its home as this build left it: its computer and web stay bound, its Computers Actor connects, and its log reports no problem"
start_on "$was" "$homev" "$work/back-$v.log" --port 0
back=""
for _ in $(seq 1 120); do
  "$was" actors --home "$homev" >"$work/back-actors.json" 2>/dev/null &&
    "$was" call agents list --home "$homev" >"$work/back-agents.json" 2>/dev/null &&
    "$was" call "$slot" history '{}' --home "$homev" >/dev/null 2>&1 &&
    node -e '
      const read = (f) => JSON.parse(require("fs").readFileSync(f, "utf8"));
      const computers = read(process.argv[1]).actors.filter((a) => a.name === "Computers" && a.state !== "closed");
      const elder = read(process.argv[2]).agents.find((a) => a.name === "Elder");
      process.exit(computers.length === 1 && computers[0].connected && elder?.status.state === "running" ? 0 : 1);
    ' "$work/back-actors.json" "$work/back-agents.json" && { back=1; break; }
  kill -0 "$pid" 2>/dev/null || { cat "$work/back-$v.log" >&2; exit 1; }
  sleep 0.5
done
[ -n "$back" ] ||
  { echo "$v's Computers Actor or agent didn't come back on its home" >&2; cat "$work/back-$v.log" >&2; exit 1; }
agent_bindings "$was" "$homev" "$elder" >"$work/bound-$v-back.txt" ||
  { echo "$v didn't say what its agent is bound to" >&2; cat "$work/back-$v.log" >&2; exit 1; }
diff "$work/bound-$v-now.txt" "$work/bound-$v-back.txt" ||
  { echo "Back on $v, its agent is not bound as this build left it" >&2; cat "$work/back-$v.log" >&2; exit 1; }
for bound in computer web; do
  grep -q "^$bound " "$work/bound-$v-back.txt" || { echo "Back on $v, its agent has no $bound" >&2; exit 1; }
done
wait_reached "$was" "$homev" "$work/bound-$v-back.txt" computer web ||
  { echo "Back on $v, its agent's computer and web aren't connected" >&2; cat "$work/back-$v.log" >&2; exit 1; }
if grep -E "didn't work|Error" "$work/back-$v.log"; then
  echo "Back on $v, it reported a problem" >&2
  exit 1
fi
echo "Back on $v, its Computers Actor is connected and its agent is bound as this build left it"
stop_app
echo "smoke passed"
