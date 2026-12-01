/**
 * What the agent's parts share, so none takes another's: a tool as its slot gives it and what
 * isn't offered, how a call through a slot is told to the looper, the name a function is offered
 * under, how long an answer and the agent's own words may be, and whose part is its words.
 */
import { type Conversed, FRAME, type Outcome, Refusal } from "@agentorg/looper";
import { NotConnected, OutcomeUnknown, Refused } from "@agentorg/sdk";
import type { z } from "zod";

/** A tool as its slot gives it, before it has the name a request offers it under. */
export interface Candidate {
  slot: string;
  name: string;
  description?: string;
  parameters: Record<string, z.core.util.JSONType>;
  /**
   * `group` is the turn's (see the looper's `Tool.run`); `loop` is the conversation whose turn
   * calls it, none for a call no conversation makes. A `tools@1` slot is sent neither.
   */
  run(input: unknown, group: string, loop?: Conversed): Promise<Outcome>;
}
/**
 * Something the model isn't offered, and why: `name` (past 64 characters as a function name),
 * `duplicate` (its function name is already taken), `limit` (past what a request can carry), or,
 * with no `tool`, the code its slot's list failed with.
 */
export interface LeftOut {
  slot: string;
  tool?: string;
  reason: string;
}

/** The first `length` UTF-16 units of `text`, never ending inside a surrogate pair. */
export function head(text: string, length: number): string {
  const cut = text.slice(0, length);
  return /[\uD800-\uDBFF]$/.test(cut) ? cut.slice(0, -1) : cut;
}

/** The code and message of what a call through a slot threw. */
export function codeOf(error: unknown): { code: string; message: string } {
  if (error instanceof Refused) return { code: error.code, message: error.message };
  if (error instanceof NotConnected)
    return { code: "not_connected", message: `${error.target} is not connected.` };
  if (error instanceof OutcomeUnknown) return { code: "outcome_unknown", message: error.message };
  return { code: "failed", message: "The call failed." };
}

/**
 * A call through a slot, as the looper is told how it went: what the slot refuses is the looper's
 * `Refusal`, with the code to show and the slot's own error as its cause.
 */
export const relayed = <T>(call: Promise<T>): Promise<T> =>
  call.catch((error: unknown) => {
    const { code, message } = codeOf(error);
    throw code === "failed" && !(error instanceof Refused)
      ? error
      : new Refusal(code, message, { cause: error });
  });

/** The name a function is offered under: `<slot>__<name>`, in the characters a name may have. */
export const offeredName = (slot: string, name: string) =>
  `${slot}__${name}`.replace(/[^A-Za-z0-9_-]/g, "_");

/** An answer is at most this many characters, so another agent's loop takes it whole. */
const BUDGET = 28_000;
/** Whether an answer is within what another agent's loop takes whole. */
export const fits = (answer: object) => JSON.stringify(answer).length <= BUDGET;

/** The owner of the part that is its words: what its voice is read from. */
export const WORDS = "agent";

/**
 * The longest the agent's own instructions may be: what a request can carry, less room for what
 * the looper tells a worker before them, its frame, and after them.
 */
export const MAX_INSTRUCTIONS = 198_000 - FRAME.length - 2;
