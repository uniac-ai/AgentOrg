/**
 * What the agent is connected to, offered to its model: every `tools@1` slot exposed to it, each
 * function as `<slot>__<name>`, and the conversations of the agents it talks to. A slot's tools
 * are listed once a turn; one that can't answer is left out, and says why, until it can. A call
 * runs through its slot, so the Hub checks and audits it like any other.
 */
import { type ToolEntry, tools as toolsInterface } from "@agentorg/interfaces";
import type { Outcome } from "@agentorg/looper";
import { type DescribedInterface, describeInterface, type ExposedSlot } from "@agentorg/sdk";
import type { Context } from "cordis";
import type { z } from "zod";
import { type Candidate, codeOf, type LeftOut } from "../shapes.js";
import type { Capability } from "../substrate.js";

/** Where the agents it talks to go among its functions: after its skills, before the rest. */
export const AGENTS_ORDER = -20;
/** Where its connections' functions go: after every other capability's. */
export const CONNECTIONS_ORDER = 10;

const TOOLS_ID = describeInterface(toolsInterface).id;

/** Whether a slot is a `tools@1`, whose tools are whatever it lists. */
export const listsTools = (described: DescribedInterface) => described.id === TOOLS_ID;

/** A `tools@1` slot as a call reaches it: through `call` as it is when the call runs. */
type ToolsSlot = { readonly call: Readonly<Record<string, (input: unknown) => Promise<unknown>>> };

/**
 * Run the tool `name` through a `tools@1` slot: its output, and its pictures; one that ran and
 * failed says so as `failed`.
 */
export const runThrough =
  (slot: ToolsSlot, name: string) =>
  async (args: unknown, group: string): Promise<Outcome> => {
    const call = slot.call.call as (input: object) => Promise<unknown>;
    const { output, failed, images } = (await call({
      name,
      arguments: args,
      group,
    })) as z.output<(typeof toolsInterface)["methods"]["call"]["output"]>;
    const pictures = images ? { images } : {};
    return failed
      ? { output, ok: false, code: "failed", ...pictures }
      : { output, ok: true, ...pictures };
  };

/**
 * What a `tools@1` slot lists now. A slot that can't answer gives no tools and says why, and is
 * asked again at the next turn. A call reads `slot.call` when it runs, so a slot that gives its
 * handle as it is then is reached through that.
 */
export async function listedBy(
  name: string,
  slot: ToolsSlot,
): Promise<{ candidates: Candidate[]; leftOut: LeftOut[] }> {
  const list = slot.call.list as (input: object) => Promise<unknown>;
  let entries: z.output<typeof ToolEntry>[];
  try {
    ({ tools: entries } = (await list({})) as { tools: typeof entries });
  } catch (error) {
    return { candidates: [], leftOut: [{ slot: name, reason: codeOf(error).code }] };
  }
  const candidates = entries.map(
    (entry): Candidate => ({
      slot: name,
      name: entry.name,
      ...(entry.description ? { description: entry.description } : {}),
      parameters: entry.inputSchema as Candidate["parameters"],
      run: runThrough(slot, entry.name),
    }),
  );
  return { candidates, leftOut: [] };
}

/**
 * The `connections` capability, which every agent holds. The functions over the agents it talks
 * to are `agentTools`'s, which its parent hands in.
 */
export const connections = ({
  agentTools,
}: {
  agentTools: (exposed: readonly ExposedSlot[], now?: () => readonly ExposedSlot[]) => Candidate[];
}): Capability => ({
  name: "connections",
  title: "Connections",
  inject: ["context", "hub"],
  apply(ctx: Context) {
    const { hub } = ctx;
    /**
     * A slot as exposed when a call runs, not when its tools were listed: a turn keeps what it
     * was offered, and a slot bound again meanwhile is reached through its new handle. One that
     * is gone answers through the handle it had, which refuses as it does.
     */
    const live = (slot: ReturnType<typeof hub.exposed>[number]) => ({
      get call() {
        return (hub.exposed().find((one) => one.slot === slot.slot) ?? slot).call;
      },
    });
    let listed: { candidates: Candidate[]; leftOut: LeftOut[] }[] = [];
    // In the order they came, each asked at once so one slow server delays only itself.
    ctx.context.turn(async () => {
      listed = await Promise.all(
        hub
          .exposed()
          .filter((slot) => listsTools(slot.described))
          .map((slot) => listedBy(slot.slot, live(slot))),
      );
    });
    ctx.context.pass(
      (request) => void request.functions.push(...agentTools(hub.exposed(), () => hub.exposed())),
      { order: AGENTS_ORDER },
    );
    ctx.context.pass(
      (request) => {
        request.functions.push(...listed.flatMap((one) => one.candidates));
        request.leftOut.push(...listed.flatMap((one) => one.leftOut));
      },
      { order: CONNECTIONS_ORDER },
    );
  },
});
