import assert from "node:assert/strict";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { verifyComputerInput } from "./computer-input.mjs";
import { checkRelease, checkReleaseFiles } from "./release-check.mjs";
import { checkInfo, checkPayload, checkRoles } from "./verify.mjs";

// Use the same prepared input as the builder, without running any payload.
assert(process.env.DESKTOP_TEST_INPUT, "The packaging tests require the verified desktop input.");
const input = verifyComputerInput(process.env.DESKTOP_TEST_INPUT);
const version = "0.0.46";
const digest = "a".repeat(64);
const manifest = {
  name: "@agentorg/cli",
  agentorgRole: "desktop",
  version,
  private: true,
  type: "module",
  exports: { "./distribution": "./dist/src/distribution.js" },
};

const connector = "@agentorg/computer-sdk";
const published = `${connector}/node_modules/@agentorg/sdk`;
const implementation = `${published}/dist/node_modules/@agentorg`;

function computerFixture(modules, put) {
  fs.cpSync(input.modules, modules, { recursive: true });
  fs.copyFileSync(input.manifest, join(dirname(modules), "desktop.json"));
  put(join(modules, "zod/package.json"), { name: "zod", version: "4.6.7" });
  put(join(modules, "zod/LICENSE"));
  put(join(modules, "@agentorg/sdk/package.json"), {
    name: "@agentorg/sdk",
    private: true,
    version: "0.0.0",
  });
  put(join(modules, "@agentorg/sdk/dist/src/index.js"));
}

function fixture(t) {
  const dir = fs.mkdtempSync(join(fs.realpathSync(tmpdir()), "AgentOrg with spaces-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const app = join(dir, "AgentOrg.app");
  const contents = join(app, "Contents");
  const core = join(contents, "Resources/agentorg");
  function put(path, body = "fixture") {
    fs.mkdirSync(dirname(path), { recursive: true });
    fs.writeFileSync(path, typeof body === "string" ? body : JSON.stringify(body));
    return path;
  }
  for (const name of ["AgentOrg", "node"]) fs.chmodSync(put(join(contents, "MacOS", name)), 0o755);
  put(join(contents, "Info.plist"));
  put(join(contents, "_CodeSignature/CodeResources"));
  put(join(contents, "Resources/runtime/LICENSE"));
  put(join(contents, "Resources/AgentOrg.icns"));
  put(join(core, "package.json"), manifest);
  put(join(core, "launch.mjs"));
  put(join(core, "place.mjs"));
  put(join(core, "bootstrap/signin.html"));
  put(join(core, "bootstrap/signin.js"));
  put(join(core, "LICENSE"));
  computerFixture(join(core, "node_modules"), put);
  for (const name of [
    "config",
    "distribution",
    "enrollment",
    "frontend",
    "desktop-computer",
    "computer-service",
    "work-folders",
    "folder-control",
  ])
    put(join(core, "dist/src", `${name}.js`));
  for (const name of [
    "@agentorg/coordinator",
    "@agentorg/person-cli",
    "@agentorg/agent-provider",
    "chatgpt",
  ]) {
    const root = join(core, "node_modules", name);
    put(join(root, "package.json"), { name });
    put(join(root, "dist/src/index.js"));
  }
  put(join(core, "frontend/frontend.json"), { version, contract: 1 });
  for (const file of [
    "app.css",
    "app.js",
    "index.html",
    "icon-16.png",
    "icon-32.png",
    "NOTICE",
    "LICENSE",
    "THIRD_PARTY_LICENSES.txt",
  ])
    put(join(core, "frontend", file));
  return { check: () => checkPayload(app, version), put, dir, contents, core };
}

test("the desktop has an independent identifier and versioned arm64 host", () => {
  const info = {
    CFBundleIdentifier: "app.agentorg.desktop",
    CFBundleExecutable: "AgentOrg",
    CFBundleIconFile: "AgentOrg.icns",
    CFBundlePackageType: "APPL",
    CFBundleShortVersionString: version,
    CFBundleVersion: version,
    LSMinimumSystemVersion: "14.0",
  };
  checkInfo(info, version);
  for (const key of [
    "NSAllowsArbitraryLoads",
    "NSAllowsArbitraryLoadsInWebContent",
    "NSAllowsLocalNetworking",
  ])
    assert.throws(() => checkInfo({ ...info, NSAppTransportSecurity: { [key]: true } }, version));
  for (const key of Object.keys(info))
    assert.throws(() => checkInfo({ ...info, [key]: "" }, version));
});

test("both executables, distribution and notices are required after relocation", (t) => {
  const { check, dir, contents, core } = fixture(t);
  check();
  for (const file of [
    "MacOS/AgentOrg",
    "MacOS/node",
    "_CodeSignature/CodeResources",
    "Resources/AgentOrg.icns",
    "Resources/agentorg/desktop.json",
    "Resources/runtime/LICENSE",
    "Resources/agentorg/frontend/NOTICE",
    "Resources/agentorg/frontend/THIRD_PARTY_LICENSES.txt",
    "Resources/agentorg/dist/src/config.js",
    "Resources/agentorg/dist/src/distribution.js",
    "Resources/agentorg/dist/src/enrollment.js",
    "Resources/agentorg/dist/src/frontend.js",
    "Resources/agentorg/dist/src/desktop-computer.js",
    "Resources/agentorg/dist/src/computer-service.js",
    "Resources/agentorg/dist/src/work-folders.js",
    "Resources/agentorg/dist/src/folder-control.js",
    "Resources/agentorg/launch.mjs",
    "Resources/agentorg/place.mjs",
    "Resources/agentorg/bootstrap/signin.html",
    "Resources/agentorg/bootstrap/signin.js",
  ]) {
    const path = join(contents, file);
    fs.renameSync(path, join(dir, "away"));
    assert.throws(check, undefined, file);
    fs.renameSync(join(dir, "away"), path);
  }
  fs.chmodSync(join(contents, "MacOS/node"), 0o644);
  assert.throws(check);
  fs.chmodSync(join(contents, "MacOS/node"), 0o755);
  fs.rmSync(join(core, "node_modules/@agentorg/agent-provider"), { recursive: true });
  assert.throws(check);
});

test("the private distribution cannot turn into a workspace or the published CLI", (t) => {
  const { check, put, core } = fixture(t);
  check();
  for (const change of [
    { name: "unexpected" },
    { version: "0.0.45" },
    { private: false },
    { type: "commonjs" },
    { bin: { agentorg: "dist/src/cli.js" } },
    { workspaces: ["packages/*"] },
    { exports: { ...manifest.exports, ".": "./dist/src/index.js" } },
    { exports: { "./distribution": "./dist/src/cli.js" } },
    {
      exports: { "./distribution": { default: "./dist/src/distribution.js", import: "./cli.js" } },
    },
  ]) {
    put(join(core, "package.json"), { ...manifest, ...change });
    assert.throws(check);
  }
  put(join(core, "package.json"), manifest);
  check();
  put(join(core, "frontend/frontend.json"), { version, contract: 2 });
  assert.throws(check);
});

test("reject links and unexpected files without touching their targets", (t) => {
  const { check, put, dir, contents, core } = fixture(t);
  const outside = put(join(dir, "outside"));
  for (const link of [fs.symlinkSync, fs.linkSync]) {
    const path = join(core, "other");
    link(outside, path);
    assert.throws(check);
    fs.unlinkSync(path);
  }
  for (const path of [
    join(core, ".env"),
    join(core, "node_modules/.npmrc"),
    join(core, "._launch.mjs"),
    join(core, "dist/src/cli.js"),
    join(core, "node_modules/@agentorg/mac-install/package.json"),
    join(core, "node_modules/node-pty/package.json"),
    join(core, "node_modules/extra.node"),
    join(core, "nested.app/Contents/Info.plist"),
    join(core, "cua-driver"),
    join(contents, "MacOS/another"),
    join(contents, "Resources/other.js"),
    join(core, "extra.js"),
    join(contents, "Library/LaunchAgents/unwanted.plist"),
  ]) {
    put(path);
    assert.throws(check);
    fs.unlinkSync(path);
    if (path.endsWith("/package.json")) fs.rmdirSync(dirname(path));
    if (path.includes("nested.app")) fs.rmSync(join(core, "nested.app"), { recursive: true });
    if (path.includes("LaunchAgents")) fs.rmSync(join(contents, "Library"), { recursive: true });
    check();
  }
  assert.equal(fs.readFileSync(outside, "utf8"), "fixture");
});

test("the desktop keeps the service and the connector's complete private SDK", (t) => {
  const { check, dir, core, put } = fixture(t);
  const modules = join(core, "node_modules");
  check();
  for (const file of [
    "@agentorg/computer/dist/agentcomputer.js",
    "@agentorg/computer/NOTICE",
    `${connector}/dist/connector/index.js`,
    `${connector}/dist/connector/desktop.js`,
    `${connector}/dist/types/connector/desktop.d.ts`,
    `${connector}/dist/skills/shipped.json`,
    `${connector}/dist/THIRD_PARTY_LICENSES.txt`,
    `${published}/LICENSE`,
    `${published}/dist/client.js`,
    ...["sdk", "interfaces", "wire"].map((name) => `${implementation}/${name}/dist/src/index.js`),
    "playwright-core/lib/coreBundle.js",
    "playwright-core/lib/webp_codec.LICENSE",
    "zod/LICENSE",
  ]) {
    const path = join(modules, file);
    fs.renameSync(path, join(dir, "away"));
    assert.throws(check, undefined, file);
    fs.renameSync(join(dir, "away"), path);
  }
  for (const folder of [
    "@agentorg/computer",
    connector,
    published,
    "@agentorg/sdk",
    "zod",
    "playwright-core",
  ]) {
    const path = join(modules, folder, "package.json");
    const bytes = fs.readFileSync(path);
    put(path, { ...JSON.parse(bytes), version: "9.9.9" });
    assert.throws(check, undefined, folder);
    fs.writeFileSync(path, bytes);
  }
  const marker = join(core, "desktop.json");
  fs.appendFileSync(marker, "\n");
  assert.throws(check, /Wrong desktop revision/);
  fs.copyFileSync(input.manifest, marker);
  check();
  const program = join(modules, "@agentorg/computer/dist/agentcomputer.js");
  fs.chmodSync(program, 0o755);
  assert.throws(check);
  fs.chmodSync(program, 0o644);
  check();
  put(join(modules, connector, "node_modules/zod/package.json"), { name: "zod" });
  assert.throws(check);
});

test("the vendor inventory rejects extra support files and mixed nested implementations", (t) => {
  const { check, core, put } = fixture(t);
  const modules = join(core, "node_modules");
  check();
  const extra = put(join(modules, "playwright-core/lib/extra.js"));
  assert.throws(check, /desktop package inventory/);
  fs.unlinkSync(extra);
  const path = join(modules, implementation, "sdk/dist/src/client.js");
  const bytes = fs.readFileSync(path);
  fs.copyFileSync(join(modules, published, "dist/client.js"), path);
  assert.throws(check, /desktop package inventory/);
  fs.writeFileSync(path, bytes);
  check();
});

function archiveFixture(t) {
  const { check: desktop, core, dir, put } = fixture(t);
  const role = (name) => (name === "desktop" ? core : join(dir, name, "agentorg"));
  for (const name of ["coordinator", "frontend", "provider"]) {
    const root = role(name);
    const pkg = name === "coordinator" ? { version } : manifest;
    put(join(root, "package.json"), { ...pkg, agentorgRole: name });
    put(join(root, "LICENSE"));
    put(join(root, name === "coordinator" ? "start.mjs" : "run.mjs"));
    if (name !== "coordinator") {
      fs.cpSync(join(core, "dist"), join(root, "dist"), { recursive: true });
      for (const module of [
        "desktop-computer",
        "computer-service",
        "work-folders",
        "folder-control",
      ])
        fs.unlinkSync(join(root, "dist/src", `${module}.js`));
    }
    const modules = {
      coordinator: ["@agentorg/coordinator", "@agentorg/person-cli"],
      provider: ["@agentorg/agent-provider", "chatgpt"],
      frontend: ["@agentorg/person-cli"],
    };
    for (const module of modules[name])
      fs.cpSync(join(core, "node_modules", module), join(root, "node_modules", module), {
        recursive: true,
      });
    if (name === "frontend")
      fs.cpSync(join(core, "bootstrap"), join(root, "bootstrap"), { recursive: true });
    if (name !== "provider")
      fs.cpSync(join(core, "frontend"), join(root, "frontend"), { recursive: true });
  }
  const coordinator = role("coordinator");
  put(join(coordinator, "place.mjs"));
  put(join(coordinator, "coordinator.json"), { version, frontend: digest });
  put(join(coordinator, "config.js"));
  fs.unlinkSync(join(role("provider"), "dist/src/frontend.js"));
  const browser = join(role("provider"), "node_modules/@agentorg/person-cli");
  const only = {
    name: "@agentorg/person-cli",
    type: "module",
    exports: { "./browser": "./dist/src/browser.js" },
  };
  put(join(browser, "package.json"), only);
  put(join(browser, "dist/src/browser.js"));
  const check = (sum = digest) => checkRoles(dir, desktop(), version, sum);
  return { check, role, put, browser, only, coordinator };
}

for (const [name, other] of [
  ["desktop", "coordinator"],
  ["coordinator", "desktop"],
  ["frontend", "provider"],
  ["provider", "frontend"],
]) {
  for (const marker of [undefined, other]) {
    test(`${name} rejects a ${marker ?? "missing"} package role`, (t) => {
      const { check, role, put } = archiveFixture(t);
      check();
      const path = join(role(name), "package.json");
      const pkg = JSON.parse(fs.readFileSync(path, "utf8"));
      put(path, { ...pkg, agentorgRole: marker });
      assert.throws(check, { message: `Expected the ${name} package role.` });
    });
  }
}

test("desktop dependencies cannot leak to a detached role", (t) => {
  const { check, role, put } = archiveFixture(t);
  check();
  for (const name of ["coordinator", "frontend", "provider"]) {
    for (const file of [
      "desktop.json",
      "dist/src/desktop-computer.js",
      "dist/src/computer-service.js",
      "dist/src/work-folders.js",
      "dist/src/folder-control.js",
    ]) {
      const path = put(join(role(name), file));
      assert.throws(check, undefined, file);
      fs.unlinkSync(path);
    }
    for (const dependency of ["@agentorg/computer", connector, "playwright-core", "node-pty"]) {
      const folder = join(role(name), "node_modules", dependency);
      put(join(folder, "package.json"), { name: dependency });
      assert.throws(check, undefined, `${name} must exclude ${dependency}`);
      fs.rmSync(folder, { recursive: true });
    }
  }
  check();
});

test("the two served copies match the standalone frontend and its compressed digest", (t) => {
  const { check, role, put, browser, only, coordinator } = archiveFixture(t);
  check();
  const owner = put(join(browser, "dist/src/index.js"));
  assert.throws(check);
  fs.unlinkSync(owner);
  put(join(browser, "package.json"), { ...only, exports: { ".": "./dist/src/browser.js" } });
  assert.throws(check);
  put(join(browser, "package.json"), only);
  check();
  assert.throws(() => check("b".repeat(64)));
  const extra = put(join(role("frontend"), "frontend", "other.js"));
  assert.throws(check);
  fs.unlinkSync(extra);
  put(join(coordinator, "frontend/app.js"), "changed");
  assert.throws(check);
});

test("the app version selects nonempty desktop notes alongside the guide", (t) => {
  const { dir, put } = fixture(t);
  const guide = put(join(dir, "DESKTOP.md"));
  const notes = put(join(dir, "release-notes", `desktop-v${version}.md`));
  const check = () => checkReleaseFiles(dir, version);
  check();
  assert.throws(() => checkReleaseFiles(dir, "0.0.45"));
  for (const file of [guide, notes]) {
    fs.unlinkSync(file);
    assert.throws(check);
    put(file, "");
    assert.throws(check);
    put(file);
  }
  check();
});

function releaseFixture() {
  const tag = `desktop-v${version}`;
  const repo = "uniac-ai/AgentOrg";
  const main = "a".repeat(40);
  const head = "b".repeat(40);
  const parent = "c".repeat(40);
  const tree = "d".repeat(40);
  const pr = {
    number: 123,
    base: { ref: "main", repo: { full_name: repo }, sha: parent },
    head: { sha: head },
    merged_at: "2026-01-01",
    merge_commit_sha: main,
  };
  const data = {
    "git/ref/heads/main": { object: { sha: main } },
    [`commits/refs/tags/${tag}`]: { sha: main },
    [`commits/${main}`]: { parents: [{ sha: parent }], commit: { tree: { sha: tree } } },
    [`commits/${main}/pulls`]: [pr],
    [`commits/${head}`]: { commit: { tree: { sha: tree } } },
  };
  for (const [sha, event] of [
    [head, "pull_request"],
    [main, "push"],
  ]) {
    const runs = ["ci", "release-desktop"].map((name) => ({
      id: sha + name,
      path: `.github/workflows/${name}.yml`,
      head_sha: sha,
      head_branch: sha === main ? "main" : "topic",
      pull_requests: [{ number: pr.number }],
      event,
      conclusion: "success",
    }));
    data[`actions/runs?head_sha=${sha}&event=${event}&per_page=100`] = { workflow_runs: runs };
    for (const run of runs) {
      const names = run.id.endsWith("ci") ? ["check (22)", "check (24)"] : ["desktop"];
      data[`actions/runs/${run.id}/jobs`] = {
        jobs: names.map((name) => ({ name, run_id: run.id, conclusion: "success", head_sha: sha })),
      };
    }
  }
  const check = (ref = tag) =>
    checkRelease({ repo, tag: ref, sha: main, version }, (key) => data[key]);
  return { check, data, main, head, pr };
}

test("desktop publishing requires its own tag and the exact green merged tree", () => {
  const { check } = releaseFixture();
  check();
  for (const tag of ["v0.0.46", "sdk-v0.0.46", "desktop-v0.0.45", "desktop-v0.0.46-rc"])
    assert.throws(() => check(tag));
});

test("an annotated tag resolves to its commit through the full tag ref", () => {
  const { check, data } = releaseFixture();
  const tag = `desktop-v${version}`;
  // A Git tag object has its own SHA. A short name could also refer to a branch.
  data[`git/ref/tags/${tag}`] = { object: { type: "tag", sha: "e".repeat(40) } };
  data[`commits/${tag}`] = { sha: "f".repeat(40) };
  check();
});

test("a shifted main or tag stops the release even after a successful preflight", () => {
  const { check, data, main } = releaseFixture();
  const tag = data[`commits/refs/tags/desktop-v${version}`];
  for (const ref of [data["git/ref/heads/main"].object, tag]) {
    check();
    ref.sha = "e".repeat(40);
    assert.throws(check, /Moved/);
    ref.sha = main;
  }
});

test("an unrelated merge, incomplete CI or untested tree stops publication", () => {
  for (const mutate of [
    ({ pr }) => {
      pr.merged_at = null;
    },
    ({ pr }) => {
      pr.base.ref = "other";
    },
    ({ main, data }) => {
      data[`commits/${main}/pulls`] = [];
    },
    ({ data, head }) => {
      data[`commits/${head}`].commit.tree.sha = "other";
    },
    ({ data, main }) => {
      data[`actions/runs/${main}ci/jobs`].jobs.pop();
    },
    ({ data, main }) => {
      data[`actions/runs/${main}ci/jobs`].jobs[0].run_id = "other";
    },
    ({ data, head }) => {
      data[`actions/runs/${head}release-desktop/jobs`].jobs[0].conclusion = "skipped";
    },
  ]) {
    const sample = releaseFixture();
    mutate(sample);
    assert.throws(() => sample.check());
  }
});

test("a pending tag push cannot shadow the latest main run for the same commit", () => {
  const { check, main, data } = releaseFixture();
  const { workflow_runs: runs } = data[`actions/runs?head_sha=${main}&event=push&per_page=100`];
  const desktop = runs[1];
  runs.unshift({ ...desktop, id: "tag", head_branch: "desktop-v0.0.46", conclusion: null });
  check();
  for (const conclusion of [null, "cancelled", "failure"]) {
    runs.unshift({ ...desktop, id: "new-main", conclusion });
    assert.throws(check, /Required push release-desktop did not pass/);
    runs.shift();
  }
  runs.splice(runs.indexOf(desktop), 1);
  assert.throws(check, /Missing push release-desktop/);
});
