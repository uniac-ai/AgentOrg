// Only the desktop pack has this private parent pipe. Ordinary AgentComputer
// installations and OpenAPI versions cannot substitute for the selected pack.
import { fork } from "node:child_process";
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
  realpathSync,
} from "node:fs";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import type { Command, StartConnector } from "./work-folders.ts";

const root = fileURLToPath(new URL("../../", import.meta.url));
const unavailable = () => new Error("The desktop computer is unavailable.");

function physical(path: string) {
  const file = lstatSync(path);
  if (!file.isFile() || file.nlink !== 1 || realpathSync.native(path) !== path) throw unavailable();
  return path;
}

export function packRevision(text: string): string {
  const { revision, openapi } = JSON.parse(text);
  if (
    typeof revision !== "string" ||
    !/^\d+\.\d+\.\d+-desktop\.[1-9]\d*$/.test(revision) ||
    openapi !== "0.0.42" ||
    text !== `${JSON.stringify({ revision, openapi })}\n`
  )
    throw unavailable();
  return revision;
}

function packaged() {
  const revision = packRevision(readFileSync(physical(join(root, "desktop.json")), "utf8"));
  function member(name: string, file: string) {
    const dir = join(root, "node_modules", "@agentorg", name);
    const pkg = JSON.parse(readFileSync(physical(join(dir, "package.json")), "utf8"));
    if (pkg.name !== `@agentorg/${name}` || pkg.version !== "0.0.42") throw unavailable();
    if (name === "computer" && pkg.bin?.agentcomputer !== file) throw unavailable();
    return physical(join(dir, file));
  }
  return {
    revision,
    program: member("computer", "dist/agentcomputer.js"),
    connector: member("computer-sdk", "dist/connector/desktop.js"),
  };
}

function privateText(data: string, name: string) {
  const file = openSync(join(data, name), constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = fstatSync(file);
    if (
      !info.isFile() ||
      info.nlink !== 1 ||
      info.uid !== process.getuid?.() ||
      (info.mode & 0o777) !== 0o600 ||
      info.size > 256
    )
      throw unavailable();
    return readFileSync(file, "utf8");
  } finally {
    closeSync(file);
  }
}

export function verifyRecord(data: string, pid: number, port: number) {
  const url = `http://127.0.0.1:${port}`;
  if (privateText(data, "server.json") !== JSON.stringify({ url, pid })) throw unavailable();
}

function frame(message: unknown) {
  if (
    !message ||
    typeof message !== "object" ||
    Array.isArray(message) ||
    Object.keys(message).length !== 3
  )
    throw unavailable();
  return message as Record<string, unknown>;
}

export function readyPort(message: unknown, selected: string) {
  const { type, port, revision } = frame(message);
  if (
    type !== "ready" ||
    revision !== selected ||
    typeof port !== "number" ||
    !Number.isInteger(port) ||
    port < 1024 ||
    port > 65535 ||
    port === 7731
  )
    throw unavailable();
  return port;
}

type Pending = { type: Command["type"]; finish(ok: boolean): void };

/** Only one outstanding operation per child. A missing or unpaired response
 * invalidates the whole service instead of guessing which grant survived. */
export async function startComputerService(data: string, startup: AbortSignal, same: () => void) {
  startup.throwIfAborted();
  same();
  const pack = packaged();
  const child = fork(pack.program, ["serve", "--lend", "--listen", "127.0.0.1:0", "--data", data], {
    cwd: data,
    env: {
      HOME: data,
      TMPDIR: data,
      PATH: "",
      PLAYWRIGHT_SKIP_BROWSER_GC: "1",
      PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD: "1",
    },
    execArgv: ["--no-addons"],
    stdio: ["ignore", "ignore", "ignore", "ipc"],
  });
  const pending = new Map<string, Pending>();
  const shutdown = new AbortController();
  const { signal } = shutdown;
  let port = 0;
  let force: NodeJS.Timeout | undefined;
  const closed = new Promise<void>((resolve) => {
    // The only open channel is IPC. A disconnect need not be followed by a
    // stdio close. The direct child's exit is authoritative after a spawn.
    function exited() {
      stop();
      clearTimeout(force);
      resolve();
    }
    child.once("exit", exited);
    child.on("error", () => {
      if (child.pid === undefined) exited();
      else stop();
    });
  });
  function stop() {
    if (signal.aborted) return;
    shutdown.abort();
    for (const request of pending.values()) request.finish(false);
    if (!child.pid || child.exitCode !== null || child.signalCode !== null) return;
    force = setTimeout(() => child.kill("SIGKILL"), 3000).unref();
    child.kill("SIGTERM");
  }
  function verify() {
    if (
      signal.aborted ||
      !child.connected ||
      !child.pid ||
      child.exitCode !== null ||
      child.signalCode !== null
    )
      throw unavailable();
    same();
    verifyRecord(data, child.pid, port);
  }

  child.once("disconnect", stop);
  startup.addEventListener("abort", stop, { once: true });
  const deadline = setTimeout(stop, 15_000).unref();
  try {
    await new Promise<void>((resolve, reject) => {
      const lost = () => reject(unavailable());
      signal.addEventListener("abort", lost, { once: true });
      child.on("message", (message) => {
        try {
          if (!port) {
            port = readyPort(message, pack.revision);
            verify();
            signal.removeEventListener("abort", lost);
            resolve();
            return;
          }
          const { type, id, ok } = frame(message);
          const request = typeof id === "string" && pending.get(id);
          if (!request || request.type !== type || typeof ok !== "boolean") throw unavailable();
          verify();
          request.finish(ok);
        } catch {
          stop();
        }
      });
    });
    verify();
  } catch {
    stop();
    await closed;
    throw unavailable();
  } finally {
    clearTimeout(deadline);
    startup.removeEventListener("abort", stop);
  }
  return {
    port,
    signal,
    closed,
    stop,
    async connector(): Promise<StartConnector> {
      verify();
      const entry = await import(pathToFileURL(physical(pack.connector)).href);
      verify();
      if (
        entry.desktopRevision !== pack.revision ||
        typeof entry.startDesktopConnector !== "function"
      )
        throw unavailable();
      return entry.startDesktopConnector;
    },
    key() {
      verify();
      const token = privateText(data, "control-token");
      if (!/^[A-Za-z0-9_-]{43}\n$/.test(token)) throw unavailable();
      return token.trim();
    },
    async request(message: Command) {
      verify();
      const { id, type } = message;
      if (!/^act_[a-f0-9]{16}$/.test(id) || pending.has(id)) throw unavailable();
      return new Promise<boolean>((resolve) => {
        const expiry = setTimeout(stop, 5000).unref();
        pending.set(id, {
          type,
          finish(ok) {
            clearTimeout(expiry);
            pending.delete(id);
            resolve(ok);
          },
        });
        try {
          child.send(message, (error) => {
            if (error) stop();
          });
        } catch {
          stop();
        }
      });
    },
  };
}
