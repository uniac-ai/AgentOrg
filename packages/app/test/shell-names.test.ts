import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

// dist/test/shell-names.test.js → the repository's root.
const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "..");

/**
 * Every shell file in the repository, each of which a Mac runs: get.sh and install.sh on a
 * person's Mac, and the scripts a release, CI or a person runs. No package writes a shell file of
 * its own: `agentorg update` runs a release's install.sh, and `agentorg start` writes a plist.
 */
const SHELL_FILES = [
  "get.sh",
  "install.sh",
  "scripts/carry-mac-app.sh",
  "scripts/check-node-sum.sh",
  "scripts/github-release.sh",
  "scripts/mac-app/build.sh",
  "scripts/mac-app/prepare-computer.sh",
  "scripts/mac-release-check.sh",
  "scripts/smoke-packed.sh",
];
/**
 * The files they write from a heredoc, by file and delimiter: install.sh's AgentOrg Core
 * Info.plist and its launcher, `agentorg`, a shell file the Mac runs; and the smoke's registry.
 */
const HEREDOCS = ["install.sh PLIST", "install.sh LAUNCHER", "scripts/smoke-packed.sh EOF"];

/** The shell files under `dir`, by their path from the root; none in what is built or installed. */
const shellFilesIn = (dir: string): string[] =>
  readdirSync(join(root, dir), { withFileTypes: true }).flatMap((entry) => {
    const path = dir ? `${dir}/${entry.name}` : entry.name;
    if (!entry.isDirectory()) return entry.name.endsWith(".sh") ? [path] : [];
    const built = ["node_modules", "dist", "agentorg-build"].includes(entry.name);
    return built || entry.name.startsWith(".") ? [] : shellFilesIn(path);
  });

/** A file's own lines, outside its heredocs, and each heredoc's text, with where each line is. */
function partsOf(file: string) {
  const own: { at: number; line: string }[] = [];
  const heredocs: { name: string; lines: { at: number; line: string }[] }[] = [];
  let open: (typeof heredocs)[number] | undefined;
  let end = "";
  readFileSync(join(root, file), "utf8")
    .split("\n")
    .forEach((line, i) => {
      const at = i + 1;
      if (open) {
        if (line.replace(/^\t+/, "") === end) open = undefined;
        else open.lines.push({ at, line });
        return;
      }
      own.push({ at, line });
      const started = /(?<!<)<<-?\s*(['"]?)([A-Za-z_]\w*)\1/.exec(line);
      if (started?.[2]) {
        end = started[2];
        open = { name: `${file} ${end}`, lines: [] };
        heredocs.push(open);
      }
    });
  return { own, heredocs };
}

// macOS's /bin/bash, 3.2, reads a character that isn't ASCII as part of a variable's name in a
// UTF-8 locale, so `$name…` names another variable, which isn't set, and `set -u` stops the script
// there. A name right before one is written `${name}`: in a script's own lines, and in each
// heredoc, which bash expands as it writes it, and whose file a Mac may run as well.
test("no shell file, nor any file one writes from a heredoc, has a variable's name right before a character that isn't ASCII", () => {
  assert.deepEqual(shellFilesIn("").sort(), [...SHELL_FILES].sort());
  const parts = SHELL_FILES.map(partsOf);
  assert.deepEqual(
    parts.flatMap(({ heredocs }) => heredocs.map(({ name }) => name)),
    HEREDOCS,
  );
  const named = /\$[A-Za-z_]\w*[^\p{ASCII}]/u;
  const found = parts.flatMap(({ own, heredocs }, i) =>
    [...own, ...heredocs.flatMap(({ lines }) => lines)]
      .filter(({ line }) => named.test(line))
      .map(({ at, line }) => `${SHELL_FILES[i]}:${at}: ${line.trim()}`),
  );
  assert.deepEqual(found, []);
});

// install.sh's lines that say which Node and which release it installs, run as a person's Mac runs
// them: by macOS's /bin/bash, in a UTF-8 locale, under `set -u`. Only where /bin/bash is 3.2.
test("install.sh says which Node and which release it installs under macOS's bash in a UTF-8 locale", (t) => {
  const version = spawnSync("/bin/bash", ["--version"], { encoding: "utf8" }).stdout ?? "";
  if (process.platform !== "darwin" || !/ version 3\.2\./.test(version)) {
    t.skip("/bin/bash here isn't macOS's bash 3.2, the one that reads such a name.");
    return;
  }
  const lines = readFileSync(join(root, "install.sh"), "utf8")
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => /^say "(?:Downloading Node|Installing AgentOrg) /.test(line));
  assert.equal(lines.length, 2, lines.join("\n"));
  const said = spawnSync(
    "/bin/bash",
    [
      "-c",
      [
        "set -u",
        `say() { printf '%s\\n' "$*"; }`,
        'NODE_VERSION="24.0.0"',
        'version="0.0.1"',
        ...lines,
      ].join("\n"),
    ],
    { encoding: "utf8", env: { PATH: "/usr/bin:/bin", LC_ALL: "en_US.UTF-8" } },
  );
  assert.deepEqual(
    { status: said.status, stdout: said.stdout, stderr: said.stderr },
    { status: 0, stdout: "Downloading Node 24.0.0…\nInstalling AgentOrg 0.0.1…\n", stderr: "" },
  );
});
