import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

// dist/test/agentcomputer-version.test.js → the repository's root and its pin of the Mac app.
const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "..");

test("AgentOrg names one AgentComputer version: the cli's SDK, its program's development pin and mac-app.json's", () => {
  const read = (...path: string[]) => JSON.parse(readFileSync(join(root, ...path), "utf8"));
  const cli = read("packages", "app", "package.json");
  const sdk = cli.dependencies["@agentorg/computer-sdk"];
  assert.match(sdk, /^\d+\.\d+\.\d+$/);
  const named = {
    "the cli's program, for its tests": cli.devDependencies["@agentorg/computer"],
    "mac-app.json": read("mac-app.json").version,
  };
  assert.deepEqual(named, Object.fromEntries(Object.keys(named).map((what) => [what, sdk])));
});
