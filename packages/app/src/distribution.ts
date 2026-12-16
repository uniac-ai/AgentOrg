// The desktop host and detached roles share this entry. Load only the chosen role's modules.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { AgentsKit } from "@agentorg/agent-provider";
import type { startCoordinator } from "@agentorg/coordinator";
import {
  checkDesktopHome,
  configOf,
  coordinatorOptions,
  type DistributionConfig,
  matchedFrontend,
  outside,
} from "./config.ts";
import { openDashboard, PairingError, pair, privateFolder } from "./enrollment.ts";
import type { Authority, folderControl } from "./folder-control.ts";

export { configOf, type DistributionConfig, PairingError };

export interface Distribution {
  readonly url?: string;
  readonly closed: Promise<{ lost: boolean }>;
  /** Only the native host can request a private handoff. */
  embeddedTicket?(): Promise<Readonly<{ ticket: string; label?: string }>>;
  readonly folders?: ReturnType<typeof folderControl>;
  /** A detached frontend retains its explicit browser command. */
  open(): Promise<boolean>;
  close(): Promise<void>;
}

type Stop = () => Promise<void>;
type StartProvider = NonNullable<Parameters<typeof startCoordinator>[0]["startProvider"]>;

async function finish(stops: Stop[]) {
  let failed = false;
  for (const stop of stops) {
    try {
      await stop();
    } catch {
      failed = true;
    }
  }
  if (failed) throw new Error("Could not stop a program.");
}

type ProviderKit = Pick<AgentsKit, "hubUrl" | "dirOf" | "programLog" | "closers" | "attempt">;
type ProviderIdentity = (
  key: "chatgpt" | "executor",
  title: string,
  bindings: Parameters<AgentsKit["identity"]>[2],
) => ReturnType<AgentsKit["identity"]>;

async function agents(
  { hubUrl, dirOf, programLog, closers, attempt }: ProviderKit,
  identity: ProviderIdentity,
  signal: AbortSignal,
  lost: () => void,
) {
  signal.throwIfAborted();
  const { startAgents } = await import("@agentorg/agent-provider");
  signal.throwIfAborted();
  const { openBrowser } = await import("@agentorg/person-cli/browser");
  signal.throwIfAborted();
  const { chatgpt, executor, closed } = await startAgents(
    {
      hubUrl,
      dirOf,
      programLog,
      closers,
      attempt,
      async personSlot() {
        throw new PairingError();
      },
      async identity(key, title, bindings) {
        signal.throwIfAborted();
        if (key !== "chatgpt" && key !== "executor") throw new PairingError();
        const actor = await identity(key, title, bindings);
        signal.throwIfAborted();
        return actor;
      },
    },
    { localLogin: openBrowser },
  );
  if (!chatgpt || !executor || !closed) throw new Error("The execution provider could not start.");
  // Subscribe before handing either ID to placement. One channel may already have closed.
  void closed.then(lost, lost);
  await Promise.resolve();
  signal.throwIfAborted();
  return { chatgpt, executor };
}

/** The coordinator's private program kit is available only inside the local process. */
function localProvider(
  home: string,
  name: string | undefined,
  signal: AbortSignal,
  lost: () => void,
): StartProvider {
  return async (coordinator, placement) => {
    signal.throwIfAborted();
    const { programKit } = await import("@agentorg/coordinator");
    signal.throwIfAborted();
    const kit = programKit(coordinator, {
      hubUrl: coordinator.hubUrl,
      root: privateFolder(join(home, "provider")),
      log() {},
    });
    coordinator.closers.unshift(() => finish(kit.closers));
    await placement.startLocalProvider({ dirOf: kit.dirOf }, (identity) =>
      agents(
        kit,
        (key, title, bindings) =>
          identity(key, key === "executor" && name ? name : title, bindings),
        signal,
        lost,
      ),
    );
    signal.throwIfAborted();
  };
}

/** Remote actors receive their own pair only. No local person channel or registration rights. */
async function attach(
  pairing: Awaited<ReturnType<typeof pair>>,
  coordinator: string,
  closers: Stop[],
  signal: AbortSignal,
  lost: () => void,
) {
  const { provider } = pairing;
  if (!provider) throw new PairingError();
  const root = privateFolder(join(pairing.root, "provider"));
  return agents(
    {
      hubUrl: `${coordinator.replace(/^http/, "ws")}/provider/hub`,
      dirOf: (name) => join(root, name),
      programLog: { info() {}, warn() {}, error() {} },
      attempt: (_, run) => run(),
      closers,
    },
    async (key) => provider[key],
    signal,
    lost,
  );
}

interface NativeHost {
  startDesktopComputer: typeof import("./desktop-computer.ts").startDesktopComputer;
  // Supplied only by the host assembled with the verified private desktop pair.
  folderControl: typeof folderControl;
}

interface Runtime {
  root: string;
  version: string;
  shutdown: AbortController;
  signal: AbortSignal;
  started: boolean;
  stops: Stop[];
  disconnected(): void;
  native?: NativeHost;
}

type Config = ReturnType<typeof configOf>;
type Local = Extract<Config, { mode: "local" | "coordinator" }>;
type Dashboard = Pick<Distribution, "open" | "embeddedTicket"> & {
  url?: string;
  folders?: Distribution["folders"];
};
const noBrowser = async () => false;

async function startComputer(home: string, runtime: Runtime, authority: Authority) {
  const { native, signal, stops, disconnected } = runtime;
  if (!native) return;
  signal.throwIfAborted();
  const service = await native.startDesktopComputer({ home, signal });
  stops.unshift(() => service.close());
  // After boot, a confirmed service shutdown retires work folders, preserving chat.
  // An unverified teardown or a missing startup capability must stop the host.
  void service.closed.then(() => {
    if (!runtime.started) disconnected();
  }, disconnected);
  signal.throwIfAborted();
  if (typeof service.attach !== "function") throw new PairingError();
  const folders = native.folderControl(service, authority, signal, disconnected);
  stops.unshift(folders.close);
  return folders;
}

async function local(config: Local, runtime: Runtime): Promise<Dashboard> {
  const { root, version, signal, stops, disconnected, native } = runtime;
  const { startCoordinator } = await import("@agentorg/coordinator");
  signal.throwIfAborted();
  const prepared = coordinatorOptions(config, root, version);
  let control: Authority["local"];
  const app = await startCoordinator({
    ...prepared,
    ...(native && {
      embeddedOnly: true,
      workFolders: true as const,
      provideLocalComputer(value: NonNullable<Authority["local"]>) {
        control = value;
      },
    }),
    startProvider:
      config.mode === "local"
        ? localProvider(config.home, config.name, signal, disconnected)
        : undefined,
  });
  stops.push(() => app.close());
  void app.closed.then((result) => {
    if (result.lost) disconnected();
    else runtime.shutdown.abort();
  }, disconnected);
  if (native) {
    if (!control) throw new PairingError();
    const folders = await startComputer(config.home, runtime, { local: control });
    return {
      folders,
      url: app.url,
      open: noBrowser,
      async embeddedTicket() {
        signal.throwIfAborted();
        return Object.freeze({ ticket: app.embeddedTicket() });
      },
    };
  }
  return {
    url: app.url,
    open: async () => !!prepared.frontend && openDashboard(signal, () => app.signInUrl()),
  };
}

async function connected(
  config: Exclude<Config, Local>,
  runtime: Runtime,
  code?: string,
): Promise<Dashboard> {
  const { root, version, signal, stops, disconnected, native } = runtime;
  outside(config.home, root);
  const frontend =
    config.mode === "provider"
      ? undefined
      : matchedFrontend(config.frontend ?? join(root, "frontend"), version, config.home);
  const pairing = await pair(config, code, fetch, signal, native ? { computer: true } : undefined);
  signal.throwIfAborted();
  const dashboard: Dashboard = { open: noBrowser };
  if (frontend && config.mode !== "provider" && pairing.open) {
    const { serveFrontend } = await import("./frontend.ts");
    signal.throwIfAborted();
    const page = await serveFrontend(
      frontend,
      join(root, "bootstrap"),
      config.coordinator,
      config.port,
      signal,
    );
    stops.push(page.close);
    signal.throwIfAborted();
    if (native) {
      const view = pairing.embedded;
      if (!view) throw new PairingError();
      stops.push(view.close);
      dashboard.embeddedTicket = async () => {
        const { code, ...presentation } = await view.open();
        signal.throwIfAborted();
        return Object.freeze({ ticket: page.embeddedTicket(code), ...presentation });
      };
    } else {
      const issue = pairing.open;
      dashboard.open = () =>
        openDashboard(signal, async () => {
          const issued = await issue();
          signal.throwIfAborted();
          return page.signInUrl(issued);
        });
    }
    dashboard.url = page.url;
  }
  if (config.mode !== "frontend") {
    await attach(pairing, config.coordinator, stops, signal, disconnected);
    dashboard.folders = await startComputer(pairing.root, runtime, { remote: pairing.computer });
  }
  signal.throwIfAborted();
  await pairing.ready();
  return dashboard;
}

export async function startDistribution(
  input: DistributionConfig,
  options: { code?: string; shutdown?: AbortController; native?: NativeHost } = {},
): Promise<Distribution> {
  const config = configOf(input);
  const { native, code } = options;
  const shutdown = options.shutdown ?? new AbortController();
  const { signal } = shutdown;
  signal.throwIfAborted();
  if ("native" in options) {
    if (
      !native ||
      typeof native.startDesktopComputer !== "function" ||
      typeof native.folderControl !== "function" ||
      (config.mode !== "local" && config.mode !== "connect") ||
      // The reserved port applies to this Mac's listener, independently of the chosen origin.
      config.port === 7731
    )
      throw new PairingError();
    checkDesktopHome(config.home, config.mode === "local");
  }
  const root = fileURLToPath(new URL("../../", import.meta.url));
  const { version } = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  const stops: Stop[] = [];
  let lost = false;
  const disconnected = () => {
    if (signal.aborted) return;
    lost = true;
    shutdown.abort();
  };
  const runtime: Runtime = {
    root,
    version,
    shutdown,
    signal,
    stops,
    disconnected,
    native,
    started: false,
  };

  // Do not run closers while a pending start can still add another owned resource.
  let dashboard: Dashboard;
  try {
    if (config.mode === "local" || config.mode === "coordinator") {
      if (code !== undefined) throw new PairingError();
      dashboard = await local(config, runtime);
    } else {
      dashboard = await connected(config, runtime, code);
    }
    signal.throwIfAborted();
    runtime.started = true;
  } catch (error) {
    shutdown.abort();
    await finish(stops);
    throw error;
  }

  let stopped!: (result: { lost: boolean }) => void;
  const closed = new Promise<{ lost: boolean }>((done) => {
    stopped = done;
  });
  let closing: Promise<void> | undefined;
  const stop = () => (closing ??= finish(stops).finally(() => stopped({ lost })));
  signal.addEventListener("abort", () => void stop().catch(() => {}), { once: true });
  return {
    ...dashboard,
    closed,
    close() {
      shutdown.abort();
      return stop();
    },
  };
}
