import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";

/** Just the static filenames and manifest the role configuration checks before starting. */
export function folders(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "distribution-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const root = join(dir, "program");
  const frontend = join(root, "frontend");
  const { version } = JSON.parse(
    readFileSync(new URL("../../package.json", import.meta.url), "utf8"),
  );
  mkdirSync(frontend, { recursive: true });
  writeFileSync(join(frontend, "frontend.json"), JSON.stringify({ version, contract: 1 }));
  for (const file of ["index.html", "app.js", "app.css", "icon-16.png", "icon-32.png"])
    writeFileSync(join(frontend, file), "");
  return { root, home: join(dir, "data"), frontend, version };
}
