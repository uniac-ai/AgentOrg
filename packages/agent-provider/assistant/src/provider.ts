/** An executor holds only live assignments. The coordinator lends each assignment its own
 * revocable agent channel and a separate slot to that single agent's durable store. */
import {
  agentExecution,
  type CapabilityDefinition,
  type Creatable,
  capability,
  capabilityProvider,
  chat,
  HELD_MAX,
  kv,
  llmSession,
  type SettingsRoot,
  tools,
} from "@agentorg/interfaces";
import { type Log, NotConnected, Refused } from "@agentorg/sdk";
import { connect } from "@agentorg/sdk/client";
import type { z } from "zod";
import type { KvStore } from "./bundled.js";
import { type AgentHub, type Channel, connector } from "./connector.js";
import {
  type AgentContext,
  type AgentPlugin,
  type AgentPlugins,
  type Capability,
  createPluginHost,
  type Without,
} from "./plugins.js";
import { head } from "./shapes.js";

/**
 * Start an agent's engine, with what the agent reaches of the Hub through its channel: the
 * provider starts one for each agent it opens, as the agent's channel opens.
 */
export type StartAgent = (
  hub: AgentHub,
  options: {
    store: KvStore;
    instructions(): string;
    mounted?(): z.infer<typeof SettingsRoot>[] | undefined;
    self?: string;
    ready?: Promise<unknown>;
    stopped?: boolean;
    plugins?: AgentPlugins;
  },
) => Engine;

/** What an agent's engine gives back, which the provider holds while the agent is on its channel. */
export interface Engine {
  /** Hold the plugins the tree it was last given names, and settle once it does. */
  hold: () => Promise<void>;
  /** The model chosen for it, if one is: the provider's default if none. */
  chosen: () => Promise<string | undefined>;
  /**
   * The capabilities it brings, which the agent mounts after its connector, in this order: its
   * model and its connections.
   */
  brings: Capability[];
  /** The models the agent can use, and the one chosen for it. */
  models(): Promise<{ models: { id: string; name: string }[]; current?: string | undefined }>;
  /** Choose the model for its next requests; with none, the provider's default. */
  setModel(model: string | undefined): Promise<void>;
  /** Stop the agent: its turns are cut and none starts until `start`. */
  stop(): Promise<void>;
  start: () => void;
  /** Close for good: its turns are cut, and none starts after. */
  close(): Promise<void>;
  /** Settles when every piece of work's latest turn has written all it will. */
  settled(): Promise<void>;
}

export interface ExecutorOptions {
  hubUrl: string;
  /** The executor has a model binding and no ability to allocate agent identities. */
  actorId: string;
  credential: string;
  /**
   * The plugins it carries, which an agent holds by name, as its settings say: none unless given.
   */
  // biome-ignore lint/suspicious/noExplicitAny: each plugin's settings are its own.
  plugins?: AgentPlugin<any>[];
  /**
   * The capabilities it offers its agents, each by the name of a plugin it carries: a capability's
   * id and its plugin's name are one and the same. None unless given.
   */
  offers?: z.infer<typeof CapabilityDefinition>[];
  /**
   * The capabilities every agent it opens mounts, as its own: no settings name them, and each is
   * mounted after its model and its connections, in this order. None unless given.
   */
  mounted?: Capability[];
  /**
   * The engine every agent it opens runs, started as the agent's channel opens: the module's start
   * hands in the assistant's own.
   */
  engine: StartAgent;
  /**
   * The template advertised for new agents. Existing agents use the coordinator’s saved instructions.
   */
  creatable: z.infer<typeof Creatable>;
  log?: Log;
}

export interface Executor {
  /** The executor actor left the Hub. Assignments may still be draining. */
  readonly closed: Promise<void>;
  /** Drain the assignments and release all ephemeral channels. */
  close(): Promise<void>;
}

/** An agent as it stands in this process. */
interface Held {
  assignment: Parameters<
    import("@agentorg/sdk").Slot<typeof agentExecution>["call"]["assign"]
  >[0] & { owner: string };
  storage: Channel & { slots: { state: import("@agentorg/sdk").Slot<typeof kv> } };
  state: "starting" | "running" | "stopped" | "down";
  /** Why it is down. */
  detail?: string;
  /** While it runs: the plugins its settings name that it runs without, and why, as its status says. */
  without?: string;
  channel?: { close(): void; readonly closed: Promise<void> };
  engine?: Engine;
  /** The plugins it holds, loaded in its own context while it is open. */
  plugins?: AgentContext;
  /** What is mounted on it, as management last gave it: none until it does. */
  mounted?: z.infer<typeof SettingsRoot>[];
  /** What is being done to it: one thing at a time. */
  queue: Promise<unknown>;
}

const quiet: Log = { info() {}, warn() {}, error() {} };

/** What a status's detail may hold, as agent.execution@1 says. */
const DETAIL_MAX = 2000;
/**
 * What a running agent's status says of a plugin it runs without: one sentence, which and why;
 * for one that didn't load, what it said, its first word in lower case unless it is in capitals.
 */
const runsWithout = ({ name, why, said = "" }: Without) => {
  const reason =
    why === "not carried"
      ? "this provider doesn't carry it"
      : why === "needs a service"
        ? "it needs a service none of its plugins provides"
        : said.trim().replace(/^[A-Z](?![A-Z])/, (first) => first.toLowerCase());
  return `It runs without ${name}: ${/[.!?]$/.test(reason) ? reason : `${reason}.`}`;
};
/**
 * All of it, one sentence a line in the order named, as many as fit in a detail; none when it
 * runs with all it was named.
 */
export const withoutOf = (without: Without[]) => {
  let detail = "";
  for (const line of without.map(runsWithout)) {
    const next = detail ? `${detail}\n${line}` : line;
    if (next.length > DETAIL_MAX) return detail || head(line, DETAIL_MAX);
    detail = next;
  }
  return detail || undefined;
};

/** Connect an executor. Only an explicit assignment starts an agent. */
export async function startExecutor(options: ExecutorOptions): Promise<Executor> {
  const log = options.log ?? quiet;
  const { hubUrl } = options;
  const offers = options.offers ?? [];
  const mounts = options.mounted ?? [];
  // As it is given them: the module's start hands in the assistant's own first.
  const plugins = options.plugins ?? [];
  const carried = new Set(plugins.map((plugin) => plugin.name));
  for (const { id } of offers)
    if (!carried.has(id)) throw new Error(`It offers ${id}, which it doesn't carry.`);
  /** Every agent's plugins, each agent in a context of its own. */
  const host = createPluginHost(log, plugins);
  const agents = new Map<string, Held>();
  let closing = false;
  const held = (agent: string) => {
    const found = agents.get(agent);
    if (!found) throw new Refused("unknown", `This executor has no assignment for ${agent}.`);
    return found;
  };
  /** An agent's engine, while it is on its channel: running, or stopped. */
  const engineOf = (agent: string) => {
    const { channel, engine, detail } = held(agent);
    if (!channel || !engine) throw new Refused("unavailable", detail ?? "It isn't running.");
    return engine;
  };
  /**
   * What an agent's model answered. A model that is away is refused as that, where the bare
   * error would reach the caller as its own slot being away.
   */
  const ofModel = <T>(asked: Promise<T>) =>
    asked.catch((error: unknown) => {
      if (error instanceof NotConnected)
        throw new Refused("not_connected", "Its model isn't connected.");
      throw error;
    });
  /** One thing at a time is done to an agent, in the order asked. */
  const queued = <T>(one: Held, work: (one: Held) => Promise<T>) => {
    const done = one.queue.then(() => work(one));
    one.queue = done.catch(() => {});
    return done;
  };
  const inTurn = <T>(agent: string, work: (one: Held) => Promise<T>) => queued(held(agent), work);

  /** Join the Hub as the agent, with its engine running, or stopped if it was left so. */
  const open = async (agent: string, one: Held) => {
    one.state = "starting";
    delete one.detail;
    delete one.without;
    // One whose connection ended joins again: what its plugins held before goes first.
    const earlier = one.plugins;
    delete one.plugins;
    await earlier?.close();
    const { stopped, credential, owner } = one.assignment;
    let engine: Held["engine"];
    let plugins: AgentPlugins | undefined;
    const store = one.storage.slots.state.call;
    try {
      // Its context: it holds the plugins its list names once its engine reads it.
      const context = await host.open(agent, { store, provides: ["hub", "model", "summary"] });
      plugins = context;
      /**
       * A plugin its settings name that it can't hold, it runs without: its status says which, and
       * why, until a later hold holds it. A change is logged once.
       */
      const held: AgentPlugins = {
        ...context,
        hold: async (named, everything) => {
          const given = await context.hold(named, everything);
          const without = withoutOf(given.without);
          if (one.plugins === context && without !== one.without) {
            if (without) {
              one.without = without;
              log.warn("An agent runs without a plugin it can't hold.", { agent, without });
            } else {
              delete one.without;
              log.info("An agent holds all the plugins its settings name again.", { agent });
            }
          }
          return given;
        },
      };
      // Its channel to the Hub is its connector's, made with its assignment; its
      // engine starts as the channel opens. What refused it is what the provider is told.
      let channel: Channel | undefined;
      let refused: unknown;
      /** Settles once what every agent has is mounted: no turn of its goes on before. */
      let isMounted = () => {};
      const mounted = new Promise<void>((resolve) => {
        isMounted = resolve;
      });
      const join = (started: (hub: AgentHub) => void) =>
        connect({
          hubUrl,
          actorId: agent,
          credential,
          slots: { model: llmSession },
          exports: { chat, capability, tools },
          log,
          start(ctx) {
            started(ctx);
            engine = options.engine(ctx, {
              store,
              instructions: () => one.assignment.instructions,
              mounted: () => one.mounted,
              self: owner,
              ready: mounted,
              stopped,
              plugins: held,
            });
          },
        }).then(
          (joined) => (channel = joined),
          (error: unknown) => {
            refused = error;
            throw error;
          },
        );
      await context.mount(connector(join)).catch((error: unknown) => {
        throw refused ?? error;
      });
      if (!channel || !engine) throw new Error("Its channel opened with no engine.");
      // What its engine brings: its model, for its capabilities' own questions, with the model
      // chosen for it, and its connections, which offer the model what is exposed to it. Then what
      // every agent is given to mount, such as its summary, which writes a work's summary once its
      // earlier steps are past the budget.
      try {
        for (const capability of [...engine.brings, ...mounts]) await context.mount(capability);
      } finally {
        isMounted();
      }
      one.channel = channel;
      one.engine = engine;
      one.plugins = context;
      one.state = stopped ? "stopped" : "running";
      const open = channel;
      void open.closed.then(() => {
        if (one.channel !== open) return;
        delete one.channel;
        one.state = "down";
        one.detail = "Its connection to the Hub ended.";
      });
    } catch (error) {
      await plugins?.close();
      one.state = "down";
      one.detail = error instanceof Error ? error.message : String(error);
      throw error;
    }
  };
  /**
   * Cut its turns, close its channel, wait until its engine has written all it will, and unload its
   * plugins.
   */
  const halt = async (one: Held) => {
    const { channel, engine, plugins } = one;
    // The channel may already be gone. Storage loss and revoke can both queue this drain.
    delete one.channel;
    delete one.engine;
    delete one.plugins;
    await engine?.close();
    channel?.close();
    await channel?.closed;
    await engine?.settled();
    await plugins?.close();
  };

  const release = async (agent: string, one: Held) => {
    try {
      await halt(one);
    } finally {
      if (agents.get(agent) === one) agents.delete(agent);
      one.storage.close();
      await one.storage.closed;
    }
  };
  const haltAll = () =>
    Promise.all(
      [...agents].map(([agent, one]) => queued(one, () => release(agent, one)).catch(() => {})),
    );

  const provider = await connect({
    hubUrl,
    actorId: options.actorId,
    credential: options.credential,
    slots: { model: llmSession },
    exports: { execution: agentExecution, capabilities: capabilityProvider },
    log,
    start(ctx) {
      /**
       * What the agent holds of its root `name` now, as its list last named: one it couldn't mount
       * says why; one its list doesn't name, it doesn't hold.
       */
      const holding = (one: Held, agent: string, name: string) => {
        // Off its channel, it can't say.
        engineOf(agent);
        return one.plugins?.list().find((held) => held.name === name && !held.parent);
      };
      ctx.exports.capabilities.implement({
        capabilities: () => ({ capabilities: offers }),
        // What it mounts it holds inside the agent: it makes no skills for management to copy.
        skill: ({ capability: name }) => {
          throw new Refused("unknown", `${name} makes no skills.`);
        },
        // What it mounts it holds inside the agent, which says how each stands itself.
        status: () => {
          throw new Refused("unimplemented", "The agent says how what it holds stands.");
        },
        mount: ({ agent, capability: name }) =>
          inTurn(agent, async (one) => {
            if (!offers.some((offer) => offer.id === name))
              throw new Refused("unknown", `This provider offers no ${name}.`);
            const held = holding(one, agent, name);
            if (!held)
              throw new Refused(
                "state",
                `What is mounted on it doesn't name ${name}: it is mounted through management, which keeps what is mounted.`,
              );
            if (held.state === "failed")
              return {
                problems: [{ message: head(held.detail ?? `${name} couldn't be mounted.`, 2000) }],
              };
            return { mounted: name };
          }),
        unmount: ({ agent, mounted }) =>
          inTurn(agent, async (one) => {
            const held = holding(one, agent, mounted);
            if (held && held.state !== "failed")
              throw new Refused("state", `What is mounted on it still names ${mounted}.`);
            return {};
          }),
      });
      ctx.exports.execution.implement({
        describe: () => ({ creatable: options.creatable }),
        async assign(assignment, { caller }) {
          const { agent, store, access, mounted } = assignment;
          if (closing || agents.has(agent))
            throw new Refused("state", "The executor cannot take this assignment.");
          const storage = await connect({
            hubUrl,
            actorId: store,
            credential: access,
            slots: { state: kv },
            log,
          });
          if (closing || agents.has(agent) || !storage.slots.state.bound) {
            storage.close();
            throw new Refused("state", "The assignment has no available store.");
          }
          const one: Held = {
            assignment: { ...assignment, owner: caller },
            storage,
            state: "starting",
            queue: Promise.resolve(),
            ...(mounted ? { mounted } : {}),
          };
          agents.set(agent, one);
          try {
            await queued(one, () => open(agent, one));
            if (closing) throw new Refused("unavailable", "The executor is stopping.");
            void storage.closed.then(() => {
              if (agents.get(agent) === one)
                void queued(one, () => release(agent, one)).catch(() => {});
            });
          } catch (error) {
            await release(agent, one);
            throw error;
          }
          return {};
        },
        async revoke({ agent, store }, { caller }) {
          const one = agents.get(agent);
          if (!one) return {};
          if (one.assignment.store !== store || one.assignment.owner !== caller)
            throw new Refused("forbidden", "This assignment expired.");
          await queued(one, () => release(agent, one));
          return {};
        },
        // Kept in memory only, and held: an agent off its channel holds it when it joins again.
        mounted: ({ agent, mounted }) =>
          inTurn(agent, async (one) => {
            one.mounted = mounted;
            if (one.channel && one.engine) await one.engine.hold();
            return {};
          }),
        status: async ({ agent }) => {
          // Why it is down; or, running, what it runs without; and what it holds while it is open.
          const { state, detail, without, plugins } = held(agent);
          const said = state === "down" ? detail : state === "running" ? without : undefined;
          const mounted = plugins
            ?.list()
            .slice(0, HELD_MAX)
            .map(({ detail: why, ...one }) => ({
              ...one,
              ...(why ? { detail: head(why, DETAIL_MAX) } : {}),
            }));
          return { state, ...(said ? { detail: said } : {}), ...(mounted ? { mounted } : {}) };
        },
        start: ({ agent }) =>
          inTurn(agent, async (one) => {
            if (one.state === "running") return {};
            one.assignment.stopped = false;
            // One whose connection ended joins again; one that is only stopped goes on.
            if (!one.channel || !one.engine) await open(agent, one);
            else {
              one.engine.start();
              one.state = "running";
            }
            return {};
          }),
        stop: ({ agent }) =>
          inTurn(agent, async (one) => {
            one.assignment.stopped = true;
            // One whose connection ended joins again, stopped, so that it can be read.
            if (!one.channel || !one.engine) await open(agent, one);
            else {
              await one.engine.stop();
              one.state = "stopped";
            }
            return {};
          }),
        models: ({ agent }) => ofModel(engineOf(agent).models()),
        // In the agent's turn, so a choice never lands after the agent is removed.
        setModel: ({ agent, model }) =>
          inTurn(agent, async () => {
            await ofModel(engineOf(agent).setModel(model));
            return {};
          }),
      });
    },
  }).catch(async (error) => {
    await haltAll();
    throw error;
  });

  void provider.closed.then(() => {
    if (!closing) {
      closing = true;
      void haltAll();
    }
  });
  return {
    closed: provider.closed,
    async close() {
      closing = true;
      await haltAll();
      provider.close();
    },
  };
}
