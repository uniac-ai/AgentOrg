// Private native capability. An activation owns exactly one connector until its close settles.
import type { startCoordinator } from "@agentorg/coordinator";
import type { DesktopComputer } from "./desktop-computer.ts";
import type { pair } from "./enrollment.ts";

type Supply = NonNullable<Parameters<typeof startCoordinator>[0]["provideLocalComputer"]>;
type Local = Parameters<Supply>[0];
type Start = Parameters<Local["activate"]>[0];
type Remote = Awaited<ReturnType<typeof pair>>["computer"];
export type Authority = { local: Local; remote?: never } | { remote?: Remote; local?: never };
type State = "unavailable" | "unpaired" | "off" | "on";
export type Service = Pick<DesktopComputer, "attach" | "closed">;

function activation(service: Service, authority: Authority, lost: () => void) {
  const attempt = new AbortController();
  const { signal } = attempt;
  let disconnect: (() => Promise<void>) | undefined;
  let approved: (() => boolean) | undefined;
  let stopping: Promise<void> | undefined;

  const start: Start = async (input) => {
    signal.throwIfAborted();
    input.signal.throwIfAborted();
    const ready = (caller?: string) =>
      !signal.aborted && !input.signal.aborted && input.ready(caller);
    const link = await service.attach({ ...input, ready });
    let drain: Promise<void> | undefined;
    const close = () => (drain ??= link.close());
    disconnect = close;
    const ended = () => {
      if (!signal.aborted) lost();
    };
    approved = ready;
    input.signal.addEventListener("abort", ended, { once: true });
    void link.closed.then(ended, ended);
    return { close };
  };

  async function connect() {
    signal.throwIfAborted();
    if (authority.local) return authority.local.activate(start, signal);
    if (!authority.remote) throw new Error();
    const { register, ...identity } = await authority.remote(signal);
    let manager: string | undefined;
    await start({
      ...identity,
      signal,
      ready: (caller) =>
        !signal.aborted && manager !== undefined && (caller === undefined || caller === manager),
    });
    signal.throwIfAborted();
    const approved = await register();
    signal.throwIfAborted();
    manager = approved;
  }

  // Publish the attempt before calling either authority, even on synchronous loss.
  const opened = Promise.resolve().then(connect);
  async function drain() {
    await opened.catch(() => {});
    try {
      await authority.local?.withdraw();
    } finally {
      await disconnect?.();
    }
  }
  return {
    opened,
    ready: () => approved?.() === true,
    stop() {
      stopping ??= drain();
      attempt.abort();
      return stopping;
    },
    signal,
  };
}

export function folderControl(
  service: Service,
  authority: Authority,
  shutdown: AbortSignal,
  fatal: () => void,
) {
  let notify!: () => void;
  const lost = new Promise<void>((resolve) => {
    notify = resolve;
  });
  let current: ReturnType<typeof activation> | undefined;
  let unavailable = false;
  async function stop() {
    const attempt = current;
    if (!attempt) return;
    await attempt.stop();
    if (current === attempt) current = undefined;
  }
  function retire() {
    if (unavailable || shutdown.aborted) return;
    unavailable = true;
    void stop().then(notify, fatal);
  }
  void service.closed.then(retire, fatal);
  shutdown.addEventListener("abort", () => void stop().catch(fatal), { once: true });

  async function request(action: "status" | "on" | "off"): Promise<State> {
    shutdown.throwIfAborted();
    if (unavailable) {
      await stop();
      return "unavailable";
    }
    if (!authority.local && !authority.remote) return "unpaired";
    if (action === "status") return current?.ready() ? "on" : "off";
    if (action === "off") {
      await stop();
      return unavailable ? "unavailable" : "off";
    }
    if (current) throw new Error("An activation is already in progress.");
    const attempt = activation(service, authority, retire);
    current = attempt;
    try {
      await attempt.opened;
      if (!attempt.ready() || attempt !== current || shutdown.aborted)
        throw new Error("The computer is no longer available.");
      return "on";
    } catch {
      if (current !== attempt) return "unavailable";
      if (!attempt.signal.aborted) unavailable = true;
      await stop();
      return "unavailable";
    }
  }
  return { request, lost, close: stop };
}
