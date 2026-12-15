// The desktop host and detached roles share this entry. Load only the chosen role's modules.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { AgentsKit } from "@agentorg/agent-provider";
import type { startCoordinator } from "@agentorg/coordinator";
import {
  configOf,
  coordinatorOptions,
  type DistributionConfig,
  matchedFrontend,
  outside,
} from "./config.ts";
import { openDashboard, PairingError, pair, privateFolder } from "./enrollment.ts";

export { configOf, type DistributionConfig, PairingError };

export interface Distribution {
  readonly url?: string;
  readonly closed: Promise<{ lost: boolean }>;
  /** Only an explicit host action opens a dashboard. A provider alone has no dashboard. */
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

export async function startDistribution(
  input: DistributionConfig,
  options: { code?: string; shutdown?: AbortController } = {},
): Promise<Distribution> {
  const config = configOf(input);
  const shutdown = options.shutdown ?? new AbortController();
  const { signal } = shutdown;
  signal.throwIfAborted();
  const root = fileURLToPath(new URL("../../", import.meta.url));
  const { version } = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));

  if (config.mode === "local" || config.mode === "coordinator") {
    if (options.code !== undefined) throw new PairingError();
    const { startCoordinator } = await import("@agentorg/coordinator");
    signal.throwIfAborted();
    const prepared = coordinatorOptions(config, root, version);
    let lost = false;
    const disconnected = () => {
      if (signal.aborted) return;
      lost = true;
      shutdown.abort();
    };
    const app = await startCoordinator({
      ...prepared,
      startProvider:
        config.mode === "local"
          ? localProvider(config.home, config.name, signal, disconnected)
          : undefined,
    });
    if (signal.aborted) {
      await app.close();
      signal.throwIfAborted();
    }
    let closing: Promise<void> | undefined;
    const stop = () => {
      closing ??= app.close();
      return closing;
    };
    const closingHost = () => void stop().catch(() => {});
    signal.addEventListener("abort", closingHost, { once: true });
    const closed = app.closed.then((result) => {
      signal.removeEventListener("abort", closingHost);
      shutdown.abort();
      return { lost: lost || result.lost };
    });
    return {
      url: app.url,
      closed,
      close: () => {
        shutdown.abort();
        return stop();
      },
      open: async () => !!prepared.frontend && openDashboard(signal, () => app.signInUrl()),
    };
  }

  outside(config.home, root);
  const frontend =
    config.mode === "provider"
      ? undefined
      : matchedFrontend(config.frontend ?? join(root, "frontend"), version, config.home);
  const stops: Stop[] = [];
  let stopped!: (result: { lost: boolean }) => void;
  const closed = new Promise<{ lost: boolean }>((done) => {
    stopped = done;
  });
  let closing: Promise<void> | undefined;
  const close = (lost = false) => {
    shutdown.abort();
    closing ??= finish(stops).finally(() => stopped({ lost }));
    return closing;
  };
  try {
    const pairing = await pair(config, options.code, fetch, signal);
    signal.throwIfAborted();
    let url: string | undefined;
    let dashboard = async () => false;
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
      stops.unshift(page.close);
      signal.throwIfAborted();
      url = page.url;
      const code = pairing.open;
      dashboard = () =>
        openDashboard(signal, async () => {
          const issued = await code();
          signal.throwIfAborted();
          return page.signInUrl(issued);
        });
    }
    if (config.mode !== "frontend") {
      // Loss of either paired actor ends this device. Only the owner can reconnect it.
      const lost = () => close(true).catch(() => {});
      await attach(pairing, config.coordinator, stops, signal, lost);
    }
    signal.throwIfAborted();
    await pairing.ready();
    signal.throwIfAborted();
    if (closing) throw new PairingError();
    return {
      url,
      closed,
      open: dashboard,
      close: () => close(),
    };
  } catch (error) {
    await close();
    throw error;
  }
}
