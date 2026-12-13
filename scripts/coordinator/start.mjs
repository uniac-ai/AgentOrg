// The standalone coordinator and its matching page. No implicit home, browser or provider.
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { startCoordinator } from "@agentorg/coordinator";
import { frontendOf } from "@agentorg/gateway";
import { openBrowser } from "@agentorg/person-cli";

const root = fileURLToPath(new URL(".", import.meta.url));
const { version } = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));

function insideProgram(folder) {
  if (folder === resolve(root) || folder.startsWith(root)) return true;
  // A missing home can still have a parent that points into the extracted program.
  let ancestor = folder;
  while (ancestor !== dirname(ancestor) && !lstatSync(ancestor, { throwIfNoEntry: false }))
    ancestor = dirname(ancestor);
  const actual = realpathSync.native(ancestor);
  const program = realpathSync.native(resolve(root));
  return actual === program || actual.startsWith(program + sep);
}

export async function start({ home }) {
  if (!home) throw new Error("A coordinator home is required (--home DIR).");
  const folder = resolve(home);
  if (insideProgram(folder)) throw new Error("Choose a home outside the program.");
  const frontend = frontendOf(join(root, "frontend"), version);
  const page = JSON.parse(readFileSync(join(frontend, "frontend.json"), "utf8"));
  if (page.version !== version) throw new Error("The frontend and coordinator versions differ.");
  const marker = join(folder, ".agentorg-coordinator");
  if (!existsSync(marker)) {
    if (existsSync(folder) && readdirSync(folder).length)
      throw new Error("Use a new directory or an existing coordinator home.");
    mkdirSync(folder, { recursive: true, mode: 0o700 });
    writeFileSync(marker, "1\n", { flag: "wx", mode: 0o600 });
  }
  if (readFileSync(marker, "utf8") !== "1\n")
    throw new Error("The coordinator home version is unsupported.");
  return startCoordinator({ home: folder, frontend, version });
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { values } = parseArgs({
    options: { home: { type: "string" }, open: { type: "boolean" } },
  });
  const app = await start({ home: values.home });
  const stop = () => void app.close();
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  console.log(`AgentOrg at ${app.url}`);
  if (values.open && !(await openBrowser(app.signInUrl()))) {
    await app.close();
    throw new Error("The browser could not be opened.");
  }
  if ((await app.closed).lost) process.exitCode = 1;
}
