// Run against the unpacked download, away from the checkout and with no extra install.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { get } from "node:http";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

const { values } = parseArgs({
  options: { browser: { type: "boolean" }, archive: { type: "string" }, home: { type: "string" } },
});
assert(values.archive && values.home, "Provide --archive FILE and --home TEMP_DIR");
const dir = mkdtempSync(join(resolve(values.home), "standalone-"));
const home = join(dir, "home");
const root = join(dir, "agentorg");

async function page(url) {
  return new Promise((done, fail) => {
    get(url, { agent: false }, (res) => {
      const bytes = [];
      res.on("data", (data) => bytes.push(data));
      res.once("error", fail);
      res.once("end", () =>
        res.statusCode === 200
          ? done(Buffer.concat(bytes))
          : fail(new Error(`HTTP ${res.statusCode}`)),
      );
    }).once("error", fail);
  });
}
async function checkPage(app) {
  const { chromium } = await import("@playwright/test");
  const browser = await chromium.launch({ headless: true, env: { ...process.env, HOME: dir } });
  try {
    const tab = await browser.newPage();
    let failed = false;
    tab.on("pageerror", () => {
      failed = true;
    });
    await tab.route("**/*", (route) => {
      if (new URL(route.request().url()).origin === app.url) return route.continue();
      failed = true;
      return route.abort();
    });
    // A navigation error can contain the one-time address. Never include it in CI output.
    try {
      await tab.goto(app.signInUrl());
      await tab.getByRole("button", { name: "Team", exact: true }).click({ timeout: 10000 });
      await tab
        .getByRole("button", { name: "Create", exact: true })
        .first()
        .waitFor({ timeout: 10000 });
    } catch {
      throw new Error("The standalone page did not reach Team from a fresh sign-in.");
    }
    assert(!failed, "Unexpected error or off-site request in the standalone page");
  } finally {
    await browser.close();
  }
}

try {
  execFileSync("tar", ["-xzf", resolve(values.archive), "-C", dir]);
  const { start } = await import(pathToFileURL(join(root, "start.mjs")).href);
  await assert.rejects(start({ home: dir }), /new directory/);
  const alias = join(dir, "program-link");
  symlinkSync(root, alias, "dir");
  await assert.rejects(
    start({ home: join(alias, "nested") }).then((app) => app.close()),
    /outside the program/,
  );
  assert(!existsSync(join(root, "nested")));
  let saved;
  for (let i = 0; i < 2; i++) {
    const app = await start({ home });
    try {
      if (values.browser && i === 0) await checkPage(app);
      const programs = await app.firstRun;
      assert(programs);
      const ids = [programs.management, programs.mcp];
      if (saved) assert.deepEqual(ids, saved);
      saved = ids;
      const identities = readdirSync(join(home, "programs"))
        .filter((f) => f.endsWith(".identity"))
        .sort();
      assert.deepEqual(identities, ["management.identity", "mcp.identity", "placement.identity"]);
      assert.match(app.url, /^http:\/\/127\.0\.0\.1:\d+$/);
      for (const file of ["index.html", "app.js", "app.css", "frontend.json"]) {
        const body = await page(`${app.url}/${file === "index.html" ? "" : file}`);
        assert(body.equals(readFileSync(join(root, "frontend", file))), file);
      }
    } finally {
      await app.close();
    }
    assert(!existsSync(join(home, "hub.lock")));
  }
  console.log("The standalone coordinator started twice and served the packaged frontend.");
} finally {
  rmSync(dir, { recursive: true, force: true });
}
