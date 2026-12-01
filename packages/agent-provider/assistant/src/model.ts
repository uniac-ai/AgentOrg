/**
 * The agent's model, which its engine makes for it, for that agent only: on `hub`, it offers
 * `model`, a capability's own question to the agent's model. It takes no arguments, so no caller
 * can mount it with another agent's identity.
 */
import type { Item, llmSession, Tool } from "@agentorg/interfaces";
import type { Slot } from "@agentorg/sdk";
import type { Context } from "cordis";
import type { z } from "zod";
import type { Capability } from "./substrate.js";

declare module "cordis" {
  interface Context {
    model: Model;
  }
}

type Respond = Slot<typeof llmSession>["call"]["respond"];
/** A capability's own question: its own words, its input, and the functions it offers. */
export interface Asked {
  instructions: string;
  input: z.input<typeof Item>[];
  tools?: z.input<typeof Tool>[];
}

/**
 * The agent's model, as its capabilities ask it. A question goes as asked: no pass runs on it, so
 * it carries the asking capability's own words only. It goes under the agent's own cache key, as
 * it goes through the agent's channel, with the model chosen for the agent. It is cancelled when
 * `signal` fires (a capability gives its own, `ctx.capabilities.signal`, so a question ends with
 * it), or when the agent stops.
 */
export interface Model {
  respond(asked: Asked, options?: { signal?: AbortSignal }): ReturnType<Respond>;
  /**
   * A request of the agent's own loops, sent as the looper made it, under its own request id and
   * with the model it chose: what the loops ask goes through here.
   */
  request(request: Parameters<Respond>[0]): ReturnType<Respond>;
  /** Stop the answer to a loop's request, if it is still being made; a model that is gone has none. */
  cancel(request: { requestId: string }): Promise<unknown>;
}

/**
 * The model capability. `chosen` reads the agent's model choice, which stays the engine's for now.
 */
export const model = (chosen: () => Promise<string | undefined>): Capability => ({
  name: "model",
  title: "Model",
  inject: ["hub"],
  provide: "model",
  apply(ctx: Context) {
    const { hub } = ctx;
    /** Each question out now, with how to cancel it. */
    const asking = new Map<string, () => void>();
    const service: Model = {
      async respond(asked, { signal } = {}) {
        if (signal?.aborted) throw new Error("It was cancelled before it was asked.");
        const requestId = `capability-${crypto.randomUUID()}`;
        const chose = await chosen();
        const cancel = () =>
          void hub.slots.model.call.cancel({ requestId }).catch(() => {
            // Gone already: nothing to stop.
          });
        signal?.addEventListener("abort", cancel, { once: true });
        asking.set(requestId, cancel);
        try {
          return await hub.slots.model.call.respond({
            requestId,
            ...(chose ? { model: chose } : {}),
            instructions: asked.instructions,
            input: asked.input,
            ...(asked.tools ? { tools: asked.tools } : {}),
          } as Parameters<Respond>[0]);
        } finally {
          signal?.removeEventListener("abort", cancel);
          asking.delete(requestId);
        }
      },
      request: (request) => hub.slots.model.call.respond(request),
      cancel: async (request) =>
        hub.slots.model.bound ? hub.slots.model.call.cancel(request) : {},
    };
    ctx.provide("model", service);
    ctx.on("agent/stopped", () => {
      for (const cancel of asking.values()) cancel();
    });
  },
});
