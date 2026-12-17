// The start of the agent provider module's programs, ChatGPT and the agent provider, each an Actor
// of its own on its own channel, with its own private folder under the home's `programs`. The kit
// every program's start uses is handed in by whoever runs them.
import { memory } from "@agentorg/memory";
import type { Log } from "@agentorg/sdk";
import { summary } from "@agentorg/summary";
import { ASSISTANT, ASSISTANT_PLUGINS, startEngine } from "assistant/engine";
import type { AgentPlugin } from "assistant/plugins";
import { type ExecutorOptions, startExecutor } from "assistant/provider";
import { type ChatGPTOptions, startChatGPT } from "chatgpt";

/**
 * What the start uses of the kit it is handed, for one start of the programs: the Hub's url, the
 * programs' log, each program's folder and Actor, the person's slots, the closers in the order that
 * lets each finish, and a step that is logged when it fails.
 */
export interface AgentsKit {
  hubUrl: string;
  programLog: Log;
  dirOf(name: string): string;
  /** The program's Actor: the one kept for it unless that is closed, or a new one. */
  identity(
    name: string,
    title: string,
    bindings: { slot: string; provider: string; export: string }[],
  ): Promise<{ actorId: string; credential: string }>;
  /** Bind the person's `slot` to `export` of `provider`, unless it is bound already. */
  personSlot(slot: string, provider: string, exported: string): Promise<void>;
  closers: (() => Promise<void>)[];
  attempt<T>(what: string, run: () => Promise<T>): Promise<T | undefined>;
}

export interface AgentsOptions {
  /** In distribution modes the provider owns sign-in and the Gateway grants plan separately. */
  localLogin?: ChatGPTOptions["localLogin"];
  /** How ChatGPT's requests leave, instead of the network. For tests. */
  fetch?: ChatGPTOptions["fetch"];
  /**
   * Capabilities the agents' executor carries and offers beside memory and control, each a plugin
   * with its definition, whose id is the plugin's name. For tests.
   */
  carried?: {
    plugin: AgentPlugin;
    offer: NonNullable<ExecutorOptions["offers"]>[number];
  }[];
}

/** The Actors running now: ChatGPT's and the agent provider's, each none if it didn't start. */
export interface Agents {
  chatgpt: string | undefined;
  executor: string | undefined;
  /** First channel to disconnect. The host still runs the closers to drain both. */
  readonly closed?: Promise<void>;
}

/**
 * Memory, as the agents' executor offers it through `capability.provider@1`: a person, an agent
 * or another program mounts it through management. It takes no arguments.
 */
export const MEMORY = {
  id: "memory",
  title: "Memory",
  description: "It remembers what you tell it to, across its conversations.",
  arguments: { type: "object" as const, properties: {}, additionalProperties: false },
};
/**
 * Control, as the agents' executor offers it: what lets an agent mount and unmount capabilities on
 * itself and on the agents it made. An AgentOrg control unit gives it too. It takes no arguments.
 */
export const CONTROL = {
  id: "control",
  title: "Control",
  description: "It mounts and unmounts capabilities on the agent itself and on the agents it made.",
  arguments: { type: "object" as const, properties: {}, additionalProperties: false },
};

/**
 * Start ChatGPT, then the agent provider: their Actors, each none if it didn't start. A step that
 * fails is logged, and the next start tries again.
 */
export async function startAgents(kit: AgentsKit, options: AgentsOptions = {}): Promise<Agents> {
  const { hubUrl, programLog, dirOf, identity, personSlot, closers, attempt } = kit;

  const channels: Promise<void>[] = [];
  const chatgpt = await attempt("ChatGPT", async () => {
    const { actorId, credential } = await identity("chatgpt", "ChatGPT", []);
    const running = await startChatGPT({
      hubUrl,
      actorId,
      credential,
      dir: dirOf("chatgpt"),
      localLogin: options.localLogin,
      log: programLog,
      ...(options.fetch ? { fetch: options.fetch } : {}),
    });
    closers.unshift(() => running.close());
    channels.push(running.closed);
    if (options.localLogin === undefined) await personSlot("login", actorId, "login");
    return actorId;
  });

  // Each agent's binding to the model comes from the provider's own, so ChatGPT goes first.
  const executor =
    chatgpt &&
    (await attempt("the agent provider", async () => {
      const { actorId, credential } = await identity("executor", "Executor", [
        { slot: "model", provider: chatgpt, export: "session" },
      ]);
      const running = await startExecutor({
        hubUrl,
        actorId,
        credential,
        // The plugins an agent's capabilities may name: the assistant's own, then memory and those
        // carried. Each is loaded only in an agent that holds it.
        plugins: [
          ...ASSISTANT_PLUGINS,
          memory,
          ...(options.carried ?? []).map(({ plugin }) => plugin),
        ],
        // What it offers to be mounted on its agents, each by the plugin's own name.
        offers: [MEMORY, CONTROL, ...(options.carried ?? []).map(({ offer }) => offer)],
        // What every agent it opens mounts: its summary, which writes a work's summary once its
        // earlier steps are past the budget.
        mounted: [summary()],
        // The engine each agent runs, and the creatable it offers: the assistant's own.
        engine: startEngine,
        creatable: ASSISTANT,
        log: programLog,
      });
      closers.unshift(() => running.close());
      channels.push(running.closed);
      return actorId;
    }));

  return { chatgpt, executor, ...(channels.length ? { closed: Promise.race(channels) } : {}) };
}
