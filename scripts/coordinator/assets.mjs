// Both coordinator layouts carry the same owner commands and the exact matching page.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, lstatSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const source = fileURLToPath(new URL("../../", import.meta.url));
const read = (file) => JSON.parse(readFileSync(file, "utf8"));

export function putCoordinator(output, page, standalone = false) {
  const { version } = read(join(source, "packages/app/package.json"));
  for (const [from, to] of [
    ["LICENSE", "LICENSE"],
    ["packages/app/dist/src/config.js", "config.js"],
    ["scripts/coordinator/start.mjs", "start.mjs"],
    ["scripts/coordinator/place.mjs", "place.mjs"],
  ])
    copyFileSync(join(source, from), join(output, to));
  const assets = standalone ? ["--strip-components=1", "agentorg/frontend"] : ["frontend"];
  execFileSync("tar", ["-xzf", page, "-C", output, ...assets]);
  const folder = join(output, "frontend");
  for (const file of [
    "frontend.json",
    "index.html",
    "app.js",
    "app.css",
    "icon-16.png",
    "icon-32.png",
    "THIRD_PARTY_LICENSES.txt",
    "LICENSE",
    "NOTICE",
  ])
    if (!lstatSync(join(folder, file)).isFile()) throw new Error(`Missing frontend file ${file}`);
  const frontend = read(join(folder, "frontend.json"));
  if (frontend.version !== version || frontend.contract !== 1)
    throw new Error("Mismatched frontend version.");
  const hash = createHash("sha256").update(readFileSync(page)).digest("hex");
  writeFileSync(
    join(output, "coordinator.json"),
    `${JSON.stringify({ version, frontend: hash }, null, 2)}\n`,
  );
}
