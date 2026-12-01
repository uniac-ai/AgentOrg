/**
 * The Hub connector, which the executor makes for each agent it runs, for that agent only: it opens
 * the agent's channel to the Hub with the identity the executor keeps for it, and offers `hub`:
 * what the agent reaches of the Hub through it. It takes no arguments, so no caller can mount it
 * with another agent's identity.
 */
import type { capability, chat, llmSession, tools } from "@agentorg/interfaces";
import type { Context as HubContext } from "@agentorg/sdk";
import type { Context } from "cordis";
import type { Capability } from "./substrate.js";

/** What the agent reaches of the Hub through its channel: its slots, its exports, what is exposed to it. */
export type AgentHub = Pick<
  HubContext<
    { model: typeof llmSession },
    { chat: typeof chat; capability: typeof capability; tools: typeof tools }
  >,
  "slots" | "exports" | "exposed" | "onExposed" | "log"
>;

/** An agent's channel to the Hub, as its connector keeps it. */
export interface Channel {
  close(): void;
  readonly closed: Promise<void>;
}

declare module "cordis" {
  interface Context {
    hub: AgentHub;
  }
}

/**
 * The Hub connector. `join` opens the agent's channel, and calls `started` with what the agent
 * reaches through it before the channel opens; the connector offers that as `hub` once it is open,
 * and closes the channel as it goes. Once the channel ends, it says it is down, with why.
 */
export const connector = (
  join: (started: (hub: AgentHub) => void) => Promise<Channel>,
): Capability => ({
  name: "connector",
  title: "Hub connector",
  inject: ["capabilities"],
  provide: "hub",
  async apply(ctx: Context) {
    const { signal } = ctx.capabilities;
    let hub: AgentHub | undefined;
    const channel = await join((started) => {
      hub = started;
    });
    ctx.effect(() => () => channel.close());
    if (!hub) throw new Error("Its channel opened with nothing to reach the Hub through.");
    ctx.provide("hub", hub);
    void channel.closed.then(() => {
      if (!signal.aborted) ctx.capabilities.say("down", "Its connection to the Hub ended.");
    });
  },
});
