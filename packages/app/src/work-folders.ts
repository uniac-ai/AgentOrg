import { join } from "node:path";

export type Command = { type: "grant"; id: string; agent: string } | { type: "retire"; id: string };

export interface ComputerActor {
  hubUrl: string;
  actorId: string;
  credential: string;
  signal: AbortSignal;
  ready(caller?: string): boolean;
}

export interface Lifetime {
  closed: Promise<void>;
  close(): Promise<void>;
}

export type StartConnector = (
  options: ComputerActor & {
    service: {
      port: number;
      apiKey: string;
      workspaces: string;
      grant(
        agent: string,
        id: string,
        signal: AbortSignal,
      ): {
        folder: Promise<string>;
        retired: Promise<void>;
      };
    };
  },
) => Promise<Lifetime>;

interface Service {
  port: number;
  signal: AbortSignal;
  connector(): Promise<StartConnector>;
  key(): string;
  request(command: Command): Promise<boolean>;
  stop(): void;
}

const unavailable = () => new Error("Work folders are unavailable.");

function ended(signal: AbortSignal) {
  return new Promise<void>((resolve) => {
    if (signal.aborted) resolve();
    else signal.addEventListener("abort", () => resolve(), { once: true });
  });
}

// A service can outlive several deliberate On/Off cycles. A connector and its
// outstanding grants belong to exactly one activation.
export function workFolders(service: Service, workspaces: string) {
  let current: Lifetime | undefined;
  let stopped = false;
  let uncertain = false;

  async function attach(actor: ComputerActor): Promise<Lifetime> {
    if (current || stopped || service.signal.aborted || actor.signal.aborted) throw unavailable();
    const stop = new AbortController();
    const signal = AbortSignal.any([stop.signal, service.signal, actor.signal]);
    const pending = new Set<Promise<void>>();
    function lost() {
      if (uncertain) return;
      stopped = true;
      uncertain = true;
      stop.abort();
      service.stop();
    }
    function grant(agent: string, id: string, lifetime: AbortSignal) {
      if (signal.aborted || lifetime.aborted || !actor.ready() || !/^[a-f0-9]{64}$/.test(agent))
        throw unavailable();
      const revoke = new AbortController();
      const active = AbortSignal.any([signal, lifetime, revoke.signal]);
      const approval = service.request({ type: "grant", id, agent });
      // A cancellation can win before the grant reply. Never pass on that
      // success, but retire it and account for the reply before we return Off.
      const retired = approval.then(async (ok) => {
        if (!ok) {
          if (service.signal.aborted) throw unavailable();
          return;
        }
        await ended(active);
        if (service.signal.aborted || !(await service.request({ type: "retire", id })))
          throw unavailable();
      });
      pending.add(retired);
      retired.then(() => pending.delete(retired), lost);
      const folder = approval.then((ok) => {
        if (!ok || active.aborted || !actor.ready()) {
          revoke.abort();
          throw unavailable();
        }
        return join(workspaces, agent);
      });
      return { folder, retired };
    }

    const starting = service.connector().then((start) => {
      signal.throwIfAborted();
      return start({
        ...actor,
        signal,
        service: { port: service.port, apiKey: service.key(), workspaces, grant },
      });
    });
    const closed = (async () => {
      const connector = await starting.catch(() => undefined);
      if (connector) {
        await Promise.race([ended(signal), connector.closed]).catch(lost);
        stop.abort();
        await connector.close().catch(lost);
      } else stop.abort();
      await Promise.allSettled(pending);
      if (uncertain) throw unavailable();
    })().finally(() => {
      current = undefined;
    });
    const handle = {
      closed,
      close() {
        stop.abort();
        return closed;
      },
    };
    current = handle;
    try {
      await starting;
      signal.throwIfAborted();
      return handle;
    } catch {
      await handle.close();
      throw unavailable();
    }
  }

  return {
    attach,
    async close() {
      stopped = true;
      await current?.close();
      // A later host close must report a failed retirement even after the
      // activation has finished its own drain and cleared the handle.
      if (uncertain) throw unavailable();
    },
  };
}
