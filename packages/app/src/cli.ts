#!/usr/bin/env node
import { execFile } from "node:child_process";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import {
  answers,
  asPerson,
  hubHome,
  openApp,
  openBrowser,
  personCall,
  signBrowserIn,
  throughApp,
  UsageError,
} from "@agentorg/person-cli";

const USAGE = `Usage: agentorg [command] [--home DIR]
       agentorg --version

  (no command) [--port N] [--no-open] [--frontend DIR]
                                            run AgentOrg: the Hub, your gateway and the frontend:
                                            the one it carries, or the folder DIR
  open                                      sign a browser in to the running app
  start [--no-open]                         run it as a background service on macOS: at every
                                            login, and again whenever it ends
  stop                                      stop the service, until agentorg start
  status                                    whether it runs, where, and as a service
  update                                    update AgentOrg and its Mac app, as the one line
                                            installed them on a Mac, on the channel it installed
  update --back [--yes]                     put back the release before the last update, with
                                            the home as it was then; what changed since is lost
  uninstall [--delete-home]                 remove the service and what the line installed,
                                            its Mac app too; the home stays unless --delete-home
  hub [--port N]                            run a bare Hub, without the shell
  actors | bindings | exports | audit       each one's list
  bind <consumer.slot> <provider.export>    hub.grants.bind
  call <slot> <method> [json]               call one of the person's slots

While the app runs, the person's commands go through it; otherwise they use the Hub home's
person-credential. The home is --home, else $AGENTORG_HUB_HOME, else
$XDG_DATA_HOME/agentorg, else ~/.local/share/agentorg.
`;

const write = (stream: NodeJS.WriteStream, text: string) => stream.write(`${text}\n`);
function usage(problem?: string): never {
  if (problem) write(process.stderr, problem);
  process.stderr.write(USAGE);
  process.exit(2);
}
function unknownOption(name: string): never {
  usage(
    `Unknown option ${name.length === 1 ? "-" : "--"}${name}. An argument that starts with - goes after --.`,
  );
}

// Loose: each command's options are checked below, so a mistake gets this command's usage.
const { values, positionals } = parseArgs({
  args: process.argv.slice(2),
  options: {
    home: { type: "string" },
    port: { type: "string" },
    frontend: { type: "string" },
    "no-open": { type: "boolean" },
    "delete-home": { type: "boolean" },
    back: { type: "boolean" },
    yes: { type: "boolean", short: "y" },
    help: { type: "boolean", short: "h" },
    version: { type: "boolean" },
  },
  allowPositionals: true,
  strict: false,
});
const [command, ...rest] = positionals as string[];
// An option a command doesn't know is a mistake, never a reason to start the app. `hub` takes
// only --home and --port.
const known =
  command === "hub"
    ? ["home", "port", "help", "version"]
    : ["home", "port", "frontend", "no-open", "help", "version"];
if (command === "uninstall") known.push("delete-home");
if (command === "update") known.push("back", "yes");
const unknown = Object.keys(values).find((name) => !known.includes(name));
if (unknown !== undefined) unknownOption(unknown);
// A value is a word of its own: an option in its place means the value is missing.
for (const [name, what] of [
  ["home", "a directory"],
  ["port", "a port number"],
  ["frontend", "a directory"],
] as const) {
  const value = values[name];
  if (typeof value === "boolean" || value === "" || value?.startsWith("-"))
    usage(`--${name} takes ${what}.`);
}
/** This core's version. */
const VERSION = (
  JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")) as {
    version: string;
  }
).version;
/** What each request of `update`, `update --back` and `status` says of who asks: this core. */
const client = `agentorg/${VERSION}`;
// With any command, --version and --help answer, and the command doesn't run.
if (values.version) {
  write(process.stdout, VERSION);
  process.exit(0);
}
if (values.help) {
  process.stdout.write(USAGE);
  process.exit(0);
}
const home = hubHome(values.home as string | undefined);

/** Whether a process lives. The app runs as this user, so one this user can't signal is gone. */
function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** The app as a home's `app.json` says, if its process lives. */
function recorded(at: string): { url: string; pid: number; version?: string } | undefined {
  try {
    const app = JSON.parse(readFileSync(join(at, "app.json"), "utf8")) as {
      url: string;
      pid: number;
      version?: string;
    };
    return alive(app.pid) ? app : undefined;
  } catch {
    return undefined;
  }
}

/** The app on a home, if its process lives and its address answers. */
async function runningOn(at: string) {
  const app = recorded(at);
  return app && (await answers(app.url)) ? app : undefined;
}

/** The running app in this home, if there is one: its address, and the CLI's token. */
function running(): { url: string; token: string } | undefined {
  const app = recorded(home);
  if (!app) return undefined;
  try {
    return { url: app.url, token: readFileSync(join(home, "cli-token"), "utf8").trim() };
  } catch {
    return undefined;
  }
}

async function runApp() {
  const port = values.port as string | undefined;
  if (port !== undefined && (!/^\d{1,5}$/.test(port) || Number(port) > 65535))
    usage("--port takes a port number.");
  // Already running on this home, as the service or in another terminal: open it, don't fight it.
  // Asked for a port or a frontend, it says it can't give them.
  const already = running();
  if (already && (await answers(already.url))) {
    write(process.stdout, `AgentOrg is already running at ${already.url}, home ${home}.`);
    if (port !== undefined || values.frontend !== undefined) {
      write(process.stderr, "Stop it first to run it with --port or --frontend.");
      process.exit(1);
    }
    if (!values["no-open"] && !(await signBrowserIn(already)))
      write(process.stdout, "No browser opened here. Run agentorg open where you have one.");
    return;
  }
  // The Hub is loaded only to run the app: a command through it needs none of it.
  const { startApp } = await import("./app.js");
  let app: Awaited<ReturnType<typeof startApp>>;
  try {
    const frontend = values.frontend as string | undefined;
    app = await startApp({
      home,
      ...(port === undefined ? {} : { port: Number(port) }),
      ...(frontend === undefined ? {} : { frontend }),
      // A home with no agents gets the Assistant, and its computer once AgentOrg Mac is there.
      firstRun: { assistant: true },
    });
  } catch (error) {
    // Another Hub already has the home, the port is taken, or the home is from a newer version.
    write(process.stderr, error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
  write(process.stdout, `AgentOrg at ${app.url}, home ${home}`);
  void app.closed.then(({ lost }) => {
    if (!lost) return;
    write(
      process.stderr,
      "The person's channel ended: another program took it, or the Hub stopped. AgentOrg stopped.",
    );
    process.exit(1);
  });
  // The sign-in code goes to the browser only, never to the terminal. With no frontend, there is
  // nothing to sign in to.
  if (!app.frontend)
    write(
      process.stdout,
      "No frontend: give one with --frontend DIR to use AgentOrg in a browser.",
    );
  else if (!values["no-open"] && !(await openBrowser(app.signInUrl())))
    write(process.stdout, "No browser opened here. Run agentorg open where you have one.");
  const stop = async () => {
    await app.close();
    process.exit(0);
  };
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
}

// A bare Hub bypasses the app's home check, and service setup writes before the app can check.
function refuseExecutorHome() {
  if (!existsSync(join(home, "programs", "agents", "agents.json"))) return;
  write(
    process.stderr,
    "This home contains executor-owned agents. Preserve it and start the coordinator in a new home.",
  );
  process.exit(1);
}

/** Run a bare Hub in the home, and leave its address in `<home>/url` for the person's commands. */
async function runHub() {
  const port = values.port as string | undefined;
  if (port !== undefined && (!/^\d{1,5}$/.test(port) || Number(port) > 65535))
    usage("--port takes a port number.");
  refuseExecutorHome();
  // The Hub is loaded only to run it: a command through it needs none of it.
  const { serve } = await import("@agentorg/hub");
  let hub: Awaited<ReturnType<typeof serve>>;
  try {
    hub = await serve({ home, port: port === undefined ? 0 : Number(port) });
  } catch (error) {
    // Another Hub already has the home, or it is from a newer version.
    write(process.stderr, error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
  write(process.stdout, `Hub at ${hub.url}, home ${home}`);
  const stop = async () => {
    await hub.close();
    process.exit(0);
  };
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
}

/**
 * The Node this runs on, as the PATH names it when it does: `process.execPath` is resolved, and a
 * package manager's versioned folder behind a link can be gone after its next upgrade.
 */
function nodeByName(): string {
  const own = realpathSync(process.execPath);
  for (const folder of (process.env.PATH ?? "").split(delimiter)) {
    const named = join(folder, "node");
    try {
      if (folder && existsSync(named) && realpathSync(named) === own) return named;
    } catch {}
  }
  return process.execPath;
}

/** The person's yes to `question` in this terminal; no where there is no terminal to ask in. */
async function confirmed(question: string): Promise<boolean> {
  if (!process.stdin.isTTY) return false;
  const { createInterface } = await import("node:readline/promises");
  const terminal = createInterface({ input: process.stdin, output: process.stdout });
  try {
    return /^y(es)?$/i.test((await terminal.question(question)).trim());
  } finally {
    terminal.close();
  }
}

/** The service commands' view of this machine: the real `launchctl`, on this account. */
async function serviceCommand(name: "start" | "stop" | "status" | "update" | "uninstall") {
  const mac = await import("@agentorg/mac-install");
  const system: import("@agentorg/mac-install").ServiceSystem = {
    platform: process.platform,
    uid: process.getuid?.() ?? 0,
    userHome: homedir(),
    launchctl: (args) =>
      new Promise((done) =>
        execFile("launchctl", args, { timeout: 30_000 }, (error, stdout, stderr) =>
          done({
            code: error ? (typeof error.code === "number" ? error.code : 1) : 0,
            stdout: String(stdout),
            stderr: String(stderr),
          }),
        ),
      ),
    // The Mac app's uninstall waits up to 45 s for its provider to end.
    command: (program, args) =>
      new Promise((done) =>
        execFile(program, args, { timeout: 120_000 }, (error, stdout, stderr) =>
          done({
            code: error ? (typeof error.code === "number" ? error.code : 1) : 0,
            stdout: String(stdout),
            stderr: error && !stderr ? error.message : String(stderr),
          }),
        ),
      ),
    running: runningOn,
    alive,
    sleep: (ms) => new Promise((done) => setTimeout(done, ms)),
  };
  try {
    if (name === "update" || name === "uninstall") {
      if (name === "uninstall")
        await mac.uninstall(system, home, {
          deleteHome: values["delete-home"] === true,
          say: (line) => write(process.stdout, line),
        });
      else if (!mac.updatable(system)) throw new mac.ServiceError(mac.ELSEWHERE);
      else if (values.back) {
        const step = mac.backStep(homedir());
        if (!step) throw new mac.ServiceError(mac.NO_STEP_BACK);
        write(process.stdout, mac.backWarning(step));
        if (!values.yes && !(await confirmed("Go back? [y/N] ")))
          throw new mac.ServiceError(
            process.stdin.isTTY
              ? "Nothing was changed."
              : "Nothing was changed: run agentorg update --back --yes to go back without being asked.",
          );
        process.exitCode = await mac.back({ ...mac.RELEASE, client }, home, step);
      } else {
        const channel = mac.recordedChannel(homedir());
        write(process.stdout, `Checking for updates on AgentOrg's ${channel} channel...`);
        process.exitCode = await mac.update({ ...mac.RELEASE, client }, home, channel);
      }
    } else if (name === "status") {
      const { lines, running: answers } = await mac.status(system, home);
      // Whether a newer release is out on the line's channel: asked at most once a day, here only.
      await mac.checkForUpdate(homedir(), { ...mac.RELEASE, client });
      const update = mac.updateLine(homedir(), VERSION);
      for (const line of update ? [...lines, update] : lines) write(process.stdout, line);
      process.exitCode = answers ? 0 : 3;
    } else if (name === "stop") {
      const { was, on } = await mac.stop(system, home);
      const other = on !== undefined && on !== home ? ` It ran on ${on}.` : "";
      write(
        process.stdout,
        was === "running"
          ? `Stopped. It won't start again, also at a login, until agentorg start.${other}`
          : was === "set-up"
            ? `The service wasn't running. It won't start at a login either, until agentorg start.${other}`
            : "AgentOrg isn't set up as a service.",
      );
    } else {
      const program = nodeByName();
      // Its PATH is this shell's, as it is now, with its Node first: what the app looks for by name
      // (agentcomputer, for one) is found under the service as it is here.
      const path = [dirname(program), ...(process.env.PATH ?? "").split(delimiter)]
        .filter((folder, at, all) => folder !== "" && all.indexOf(folder) === at)
        .join(delimiter);
      const data = process.env.AGENTCOMPUTER_DATA;
      const { url, note } = await mac.start(system, {
        program,
        cli: fileURLToPath(import.meta.url),
        version: VERSION,
        home,
        env: { PATH: path, ...(data ? { AGENTCOMPUTER_DATA: data } : {}) },
      });
      write(
        process.stdout,
        `AgentOrg is running at ${url}, home ${home}, as a service: it starts at every login, and again whenever it ends.${note ? ` ${note}` : ""}`,
      );
      const app = running();
      if (!values["no-open"] && app && !(await signBrowserIn(app)))
        write(process.stdout, "No browser opened here. Run agentorg open where you have one.");
    }
  } catch (error) {
    if (!(error instanceof mac.ServiceError)) throw error;
    write(process.stderr, error.message);
    process.exit(1);
  }
}

if (command === undefined) await runApp();
else if (["start", "stop", "status", "update", "uninstall"].includes(command)) {
  if (rest.length > 0) usage(`agentorg ${command} takes no arguments.`);
  if (values.port !== undefined || values.frontend !== undefined)
    usage(`agentorg ${command} takes no --port or --frontend.`);
  if (values.yes && !values.back) usage("--yes goes with agentorg update --back.");
  if (command === "start") refuseExecutorHome();
  await serviceCommand(command as "start" | "stop" | "status" | "update" | "uninstall");
} else if (command === "open") await openApp(home, running());
else if (command === "hub") await runHub();
else {
  let call: ReturnType<typeof personCall>;
  try {
    call = personCall(command, rest);
  } catch (error) {
    if (!(error instanceof UsageError)) throw error;
    usage(error.message);
  }
  if (!call) usage(`Unknown command ${JSON.stringify(command)}.`);
  const app = running();
  // With no app answering, it acts as the person over the Hub's channel itself, which takes no
  // --frontend or --no-open.
  if (!app || (await throughApp(app, call)) === "unreachable") {
    const other = (["frontend", "no-open"] as const).find((name) => values[name] !== undefined);
    if (other !== undefined) unknownOption(other);
    await asPerson(home, call);
  }
}
