import { lstatSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { join } from "node:path";
import { startComputerService } from "./computer-service.ts";
import { type ComputerActor, type Lifetime, workFolders } from "./work-folders.ts";

type Options = { home: string; signal: AbortSignal };

export interface DesktopComputer extends Lifetime {
  attach(actor: ComputerActor): Promise<Lifetime>;
}

function directory(path: string) {
  const info = lstatSync(path, { bigint: true });
  if (
    !info.isDirectory() ||
    !process.getuid ||
    info.uid !== BigInt(process.getuid()) ||
    (info.mode & 0o777n) !== 0o700n ||
    realpathSync.native(path) !== path
  )
    throw new Error("A private desktop computer folder is required.");
  return [info.dev, info.ino, info.birthtimeNs].join("-");
}

function inside(parent: string, name: string) {
  const path = join(parent, name);
  if (!lstatSync(path, { throwIfNoEntry: false })) mkdirSync(path, { mode: 0o700 });
  directory(path);
  return path;
}

export async function startDesktopComputer({ home, signal }: Options): Promise<DesktopComputer> {
  signal.throwIfAborted();
  directory(home);
  const computer = inside(home, "computer");
  const services = inside(computer, "service");
  const data = mkdtempSync(join(services, "run-"));
  const owned = [home, computer, services, data].map((path) => ({ path, id: directory(path) }));
  const verify = () => {
    if (owned.some(({ path, id }) => directory(path) !== id))
      throw new Error("The desktop computer folder changed.");
  };
  const remove = () => {
    verify();
    rmSync(data, { recursive: true });
  };
  let service: Awaited<ReturnType<typeof startComputerService>>;
  try {
    service = await startComputerService(data, signal, verify);
  } catch {
    remove();
    throw new Error("The desktop computer could not start.");
  }
  const folders = workFolders(service, join(computer, "workspaces"));
  const stop = new AbortController();
  const lifetime = AbortSignal.any([signal, stop.signal, service.signal]);
  const closed = new Promise<void>((resolve) => {
    if (lifetime.aborted) resolve();
    else lifetime.addEventListener("abort", () => resolve(), { once: true });
  }).then(async () => {
    try {
      await folders.close();
    } finally {
      service.stop();
      await service.closed;
      remove();
    }
  });
  if (lifetime.aborted) {
    await closed;
    throw new Error("The desktop computer stopped.");
  }
  return {
    attach: (actor) => {
      lifetime.throwIfAborted();
      return folders.attach({ ...actor, signal: AbortSignal.any([actor.signal, lifetime]) });
    },
    closed,
    close() {
      stop.abort();
      return closed;
    },
  };
}
