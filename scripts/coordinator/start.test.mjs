// Exercise the packaged entry with an inert coordinator, no listener or home.
import assert from "node:assert/strict";
import { copyFileSync, existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";

export const configOf = (options) => options;
export const coordinatorOptions = ({ home }) => ({ home });
export const startCoordinator = (options) => options;
export const invitePipe = () => assert.fail("Unexpected invitation");
export const openBrowser = () => assert.fail("Unexpected browser");

test("only the matched standalone coordinator opts in to work folder invitations", async (t) => {
  const temp = mkdtempSync(join(tmpdir(), "standalone role "));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const imports = [
    "@agentorg/coordinator",
    "@agentorg/person-cli/browser",
    "./config.js",
    "./place.mjs",
  ];
  const hooks = registerHooks({
    resolve(name, context, next) {
      if (imports.includes(name)) return { shortCircuit: true, url: import.meta.url };
      return next(name, context);
    },
  });
  t.after(() => hooks.deregister());
  const home = join(temp, "unused");
  for (const agentorgRole of [undefined, "frontend", "provider", "desktop", "coordinator"]) {
    const entry = join(temp, `start-${agentorgRole}.mjs`);
    copyFileSync(new URL("./start.mjs", import.meta.url), entry);
    writeFileSync(join(temp, "package.json"), JSON.stringify({ version: "fixture", agentorgRole }));
    const { start } = await import(pathToFileURL(entry));
    assert.deepEqual(
      await start({ home }),
      agentorgRole === "coordinator" ? { home, workFolders: true } : { home },
    );
    assert(!existsSync(home));
  }
});
