import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { folders, isReference, listOf, literals, sharedName, siblingOf } from "./check-imports.mjs";

/** The references the scanner finds in a source, as `line text`, with `(import)` on specifiers. */
const found = (source) =>
  literals(source)
    .filter(isReference)
    .map(({ line, text, specifier }) => `${line} ${text}${specifier ? " (import)" : ""}`);

test("comments are skipped", () => {
  const source = [
    '// import { Hub } from "@agentorg/hub";',
    '/* "@agentorg/mcp", and over',
    '   two lines: import "./gone.js" */',
    '/** `@agentorg/shell`\'s build */ const name = "@agentorg/manager";',
  ].join("\n");
  assert.deepEqual(found(source), ["4 @agentorg/manager"]);
});

test("a // inside a string doesn't start a comment", () => {
  const source = [
    'const url = "https://example.test/a"; const hub = "@agentorg/hub";',
    `const page = \`http://127.0.0.1:\${port}/\`; // "@agentorg/mcp"`,
    "fetch('//cdn.example.test/x.js'); import('./later.js');",
  ].join("\n");
  assert.deepEqual(found(source), ["1 @agentorg/hub", "3 ./later.js (import)"]);
});

test("a name held in a variable or resolved counts; one inside a sentence doesn't", () => {
  const source = [
    'const name = "@agentorg/hub";',
    "loaded = await import(name);",
    'createRequire(import.meta.url).resolve("@agentorg/shell/package.json");',
    'write("agentorg hub needs @agentorg/hub installed next to @agentorg/sdk.");',
    `throw new Error(\`@agentorg/hub didn't load: \${error}\`);`,
  ].join("\n");
  assert.deepEqual(found(source), ["1 @agentorg/hub", "3 @agentorg/shell/package.json"]);
});

test("relative specifiers of import, export, import() and require() count", () => {
  const source = [
    'import { a } from "./a.js";',
    "import type { B } from '../src/b.ts';",
    'import "./side-effect.js";',
    'export * from "./c.js";',
    "const d = await import(`./d.js`);",
    'const e = require("../e.cjs");',
    'const notes = "./notes.txt";',
    'import { z } from "zod";',
  ].join("\n");
  assert.deepEqual(found(source), [
    "1 ./a.js (import)",
    "2 ../src/b.ts (import)",
    "3 ./side-effect.js (import)",
    "4 ./c.js (import)",
    "5 ./d.js (import)",
    "6 ../e.cjs (import)",
    "8 zod (import)",
  ]);
});

test("a path up into a sibling workspace's folder counts", () => {
  const source = [
    'readFileSync(at("../app/package.json"), "utf8");',
    'json(new URL("../../app/package.json", import.meta.url));',
    'readFileSync(new URL("../dist/index.html", import.meta.url));',
  ].join("\n");
  assert.deepEqual(found(source), ["1 ../app/package.json", "2 ../../app/package.json"]);
});

test("a path up into a nested workspace's folder counts, by its path or by its name", () => {
  const source = [
    'join(here, "../../../coordinator/mcp/dist/test/fixtures/server.js");',
    'readFileSync(new URL("../../looper/package.json", import.meta.url));',
    'readFileSync(new URL("../../coordinator/package.json", import.meta.url));',
  ].join("\n");
  assert.deepEqual(found(source), [
    "1 ../../../coordinator/mcp/dist/test/fixtures/server.js",
    "2 ../../looper/package.json",
  ]);
  assert.deepEqual(siblingOf("../../../coordinator/mcp/dist/test/fixtures/server.js"), {
    dir: "packages/coordinator/mcp",
    path: "packages/coordinator/mcp/dist/test/fixtures/server.js",
  });
  // From the assistant's test, ../../ climbs only to agent-provider/, where the looper sits.
  assert.deepEqual(siblingOf("../../looper/package.json"), {
    dir: "packages/agent-provider/looper",
    path: "packages/agent-provider/looper/package.json",
  });
});

test("a name two workspaces share isn't a folder's name: a literal using it fails, naming both", () => {
  const [named, shared] = folders([
    "packages/coordinator/kv",
    "packages/agent-provider/kv",
    "packages/app",
  ]);
  assert.deepEqual(Object.fromEntries(named), {
    "coordinator/kv": "packages/coordinator/kv",
    "agent-provider/kv": "packages/agent-provider/kv",
    app: "packages/app",
  });
  assert.deepEqual(Object.fromEntries(shared), {
    kv: ["packages/coordinator/kv", "packages/agent-provider/kv"],
  });
  // Here, start is the folder of both the coordinator's start and the agent provider's.
  const source = [
    'readFileSync(new URL("../../start/package.json", import.meta.url));',
    'import { startAgents } from "../../start/src/index.ts";',
    'join(here, "../../../coordinator/start/package.json");',
  ].join("\n");
  const references = literals(source).filter(isReference);
  assert.deepEqual(
    references.map((one) => sharedName("packages/app/test/any.ts", one)),
    [
      "packages/app/test/any.ts:1 writes ../../start/, which is the folder of both " +
        "packages/coordinator/start and packages/agent-provider/start: write its path under " +
        "packages/ (coordinator/start or agent-provider/start)",
      // An import's specifier is resolved against its file, which says which.
      undefined,
      // A path under packages/ says which, and is judged as any sibling's path is.
      undefined,
    ],
  );
  assert.deepEqual(siblingOf("../../../coordinator/start/package.json"), {
    dir: "packages/coordinator/start",
    path: "packages/coordinator/start/package.json",
  });
});

test("a nested workspace's tests and scripts go on the tests-and-scripts list", () => {
  assert.equal(
    listOf("packages/agent-provider/assistant/test/provider.test.ts"),
    "crossings in tests and scripts",
  );
  assert.equal(listOf("packages/coordinator/hub/scripts/any.js"), "crossings in tests and scripts");
  assert.equal(listOf("packages/shell/test/frontend.test.ts"), "crossings in tests and scripts");
  assert.equal(listOf("packages/agent-provider/assistant/src/provider.ts"), "crossings in src");
  assert.equal(listOf("packages/agent-provider/test/stray.ts"), "crossings in src");
});

test("regular expressions, JSX text and code in a template don't throw the reading off", () => {
  const source = [
    "const quote = /[\"'`]/g; const slash = /\\/\\//;",
    'const a = x / 2; const b = "@agentorg/hub";',
    `const t = \`one \${\`two \${"@agentorg/mcp"}\`} three\`;`,
    "const p = <p>Don't stop</p>;",
    'const c = "@agentorg/manager";',
  ].join("\n");
  assert.deepEqual(found(source), ["2 @agentorg/hub", "3 @agentorg/mcp", "5 @agentorg/manager"]);
});

test("shell and manager have no circular local runtime imports", async () => {
  // Let the shell's bundler resolve TS, TSX and re-exports and erase type-only references.
  const fromShell = createRequire(new URL("../packages/shell/package.json", import.meta.url));
  const { build } = fromShell("esbuild");
  const { metafile } = await build({
    absWorkingDir: fileURLToPath(new URL("../", import.meta.url)),
    entryPoints: [
      "packages/shell/src/**/*.tsx",
      "packages/shell/src/**/*.ts",
      "packages/coordinator/manager/src/**/*.ts",
    ],
    bundle: true,
    packages: "external",
    platform: "node",
    format: "esm",
    outdir: "dist",
    write: false,
    metafile: true,
  });
  const done = new Set();
  const visiting = new Set();
  function visit(file) {
    if (done.has(file)) return;
    if (visiting.has(file)) assert.fail([...visiting, file].join(" → "));
    visiting.add(file);
    for (const edge of metafile.inputs[file].imports)
      if (!edge.external && edge.kind !== "dynamic-import") visit(edge.path);
    visiting.delete(file);
    done.add(file);
  }
  for (const file of Object.keys(metafile.inputs)) visit(file);
});
