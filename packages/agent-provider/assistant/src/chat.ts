/**
 * An agent's conversations: one with each party that talks to it, found by who calls, each with
 * its entry in the store and the looper's thread it is. A conversation is made by its first
 * message. The entries are read when a conversation is first asked for, all of them, and then
 * stay in memory.
 */
import { type ChatMessage, Conversation, type chat, LATEST_TEXT_MAX } from "@agentorg/interfaces";
import type { Looper, LooperOut } from "@agentorg/looper";
import { type Export, type Log, Refused } from "@agentorg/sdk";
import { z } from "zod";
import type { KvStore as Store } from "./bundled.js";
import { head } from "./shapes.js";

type Listed = z.input<typeof Conversation>;
type Message = z.input<typeof ChatMessage>;
type Input<M extends keyof (typeof chat)["methods"]> = z.output<
  (typeof chat)["methods"][M]["input"]
>;
type Emitted<E extends keyof (typeof chat)["events"]> = z.input<
  (typeof chat)["events"][E]["payload"]
>;

/** Maximum number of conversation entries to load at once. */
const READS = 16;
const PAGE = 50;
/** The person, as the Hub names them when they call. */
const PERSON = "person";
/** A conversation's entry is kept under `conversations/<with>`. */
const CONVERSATIONS = "conversations/";
const entryKey = (party: string) => CONVERSATIONS + encodeURIComponent(party);
/** What is kept of a conversation beside its record. */
const Stored = z.object({
  /** The looper's thread it is. */
  thread: z.string(),
  at: z.string(),
  /** Its place in the list: the highest is the conversation a message was last sent in. */
  order: z.number(),
  latest: Conversation.shape.latest,
  /** Why a message in it got no answer, until its next reply. */
  problem: z.object({ code: z.string(), message: z.string() }).optional(),
});
type Stored = z.output<typeof Stored>;
interface Held {
  /** Who it is with. */
  with: string;
  stored: Stored;
}

/** Every key under `prefix`, in order. */
async function keysUnder(store: Store, prefix: string) {
  const keys: string[] = [];
  let after: string | undefined;
  do {
    const page = await store.list({ prefix, limit: 1000, ...(after ? { after } : {}) });
    keys.push(...page.keys);
    after = page.next ?? undefined;
  } while (after);
  return keys;
}

/**
 * Serve chat@1 from the agent's conversations, with `looper`'s calls by thread; and give the
 * agent's loop what it takes of them: when they are read, who a message in a thread is from, what
 * the looper says of a thread, the thread of a party's conversation, and when they have settled.
 */
export function serveChat(
  exports: { chat: Export<typeof chat> },
  options: {
    store: Store;
    looper: Pick<Looper, "send" | "answer" | "page">;
    log: Log;
  },
) {
  const { store, looper, log } = options;
  /** Each event of a conversation goes to its party, `to`, and to the person; a status to all. */
  const emit: {
    message(message: Emitted<"message">, to: string): void;
    delta(delta: Emitted<"delta">, to: string): void;
    progress(progress: Emitted<"progress">, to: string): void;
    status(status: Emitted<"status">): void;
    chat(entry: Listed, to: string): void;
  } = {
    message: (message, to) => exports.chat.emit("message", message, { to }),
    delta: (delta, to) => exports.chat.emit("delta", delta, { to }),
    progress: (progress, to) => exports.chat.emit("progress", progress, { to }),
    status: (status) => exports.chat.emit("status", status),
    chat: (entry, to) => exports.chat.emit("chat", entry, { to }),
  };
  /** The highest place in the list given so far. */
  let top = 0;
  /** Entries being written, one after another, so the latest written is the latest said. */
  let writing: Promise<unknown> = Promise.resolve();
  /** The conversations, by whom they are with and by their thread, once their entries are read. */
  const conversations = new Map<string, Held>();
  const byThread = new Map<string, Held>();
  let loaded: Promise<Map<string, Held>> | undefined;
  /** Whether the agent is working, as its looper last said. */
  let working = false;
  const stateNow = () => ({ state: working ? ("working" as const) : ("idle" as const) });
  /** A conversation's event, to its party and to the person. */
  const tell = (held: Held, each: (to: string) => void) => {
    each(held.with);
    if (held.with !== PERSON) each(PERSON);
  };
  /** What the looper says of a conversation's thread, and whether the agent is working. */
  const out: Required<Pick<LooperOut, "message" | "delta" | "progress" | "working" | "failed">> = {
    message(thread, message) {
      const held = byThread.get(thread);
      if (!held) return;
      sent(held, message);
      tell(held, (to) => emit.message({ ...message, with: held.with }, to));
    },
    delta(thread, id, text) {
      const held = byThread.get(thread);
      if (held) tell(held, (to) => emit.delta({ with: held.with, id, text }, to));
    },
    // What became of a message the party said, with the step at work on it while it is taken,
    // and the reaction it was closed with.
    progress(thread, id, state, step, reaction) {
      const held = byThread.get(thread);
      if (held)
        tell(held, (to) =>
          emit.progress(
            {
              with: held.with,
              id,
              state,
              ...(step ? { step } : {}),
              ...(reaction ? { reaction } : {}),
            },
            to,
          ),
        );
    },
    working(on) {
      working = on;
      emit.status(stateNow());
    },
    // A message in the conversation got no answer: it is told why. The looper says this
    // before it says the agent is idle.
    failed(thread, { code, message }) {
      const held = byThread.get(thread);
      if (!held) return;
      held.stored.problem = { code: head(code, 128), message: head(message, 2000) };
      told(held);
    },
  };

  const entryOf = ({ with: party, stored }: Held): Listed => ({
    with: party,
    at: stored.at,
    ...(stored.latest ? { latest: stored.latest } : {}),
    ...(stored.problem ? { problem: stored.problem } : {}),
  });
  /** Write a conversation's entry as it now is, after any write before it. */
  const save = (held: Held) => {
    const value = { ...held.stored };
    const written = writing.then(() => store.set({ key: entryKey(held.with), value }));
    writing = written.catch(() => {});
    return written;
  };
  /** Say a conversation's entry as it now is; its write follows. */
  const told = (held: Held) => {
    // What it tells is already so: an entry that can't be written is behind until the next.
    save(held).catch((error: unknown) =>
      log.error("A conversation's entry couldn't be stored.", {
        with: held.with,
        error: String(error),
      }),
    );
    tell(held, (to) => emit.chat(entryOf(held), to));
  };
  /**
   * A message moves its conversation to the front of the list and is its latest; a reply also
   * ends its problem.
   */
  const sent = (held: Held, message: Message) => {
    held.stored.order = ++top;
    held.stored.latest = {
      id: message.id,
      at: message.at,
      role: message.role,
      text: head(message.text, LATEST_TEXT_MAX),
    };
    if (message.role === "assistant") delete held.stored.problem;
    told(held);
  };
  const hold = (party: string, stored: Stored) => {
    const held = { with: party, stored };
    conversations.set(party, held);
    byThread.set(stored.thread, held);
    top = Math.max(top, stored.order);
    return held;
  };

  const load = () => {
    if (loaded) return loaded;
    const attempt = (async () => {
      const keys = await keysUnder(store, CONVERSATIONS);
      for (let at = 0; at < keys.length; at += READS) {
        const some = keys.slice(at, at + READS);
        const values = await Promise.all(some.map((key) => store.get({ key })));
        some.forEach((key, i) => {
          const stored = Stored.safeParse(values[i]?.value);
          if (!stored.success) {
            log.warn("A conversation's entry didn't read back; it is left out.", { key });
            return;
          }
          hold(decodeURIComponent(key.slice(CONVERSATIONS.length)), stored.data);
        });
      }
      return conversations;
    })();
    loaded = attempt;
    attempt.catch(() => {
      if (loaded === attempt) loaded = undefined;
    });
    return attempt;
  };
  /** A party's first message while it is being said: its others wait for it, one at a time. */
  const beginning = new Map<string, Promise<unknown>>();
  const chats = {
    /**
     * Say a message in the caller's conversation, which it begins if there is none. A message in a
     * conversation no work follows is put to the agent's main loop. When that answers it itself,
     * the conversation stays no work's, and its next message is put to the main loop too. When it
     * gives it to new work or to work there is, that work follows the conversation from then on,
     * beside any that already does. A message there goes to each piece of work in a turn, at its
     * next model request, or, with none in a turn, to the one that follows it if only one does, or
     * else to the work the main loop gives it to, told which was last active; that one starts a turn.
     */
    async send(input: Input<"send">, caller: string): Promise<{ messageId: string }> {
      const all = await load();
      for (let first = beginning.get(caller); first; first = beginning.get(caller))
        await first.catch(() => {});
      // Nothing waits from here to its first message being set: one first message at a time.
      const found = all.get(caller);
      // A card's answer, said as the party's message by the looper, which holds the card: refused
      // where the card isn't open, or no conversation holds one.
      if ("answer" in input) {
        if (!found) throw new Refused("state", "That card isn't open.");
        return looper.answer(found.stored.thread, input.answer);
      }
      const { text = "", images } = input;
      if (found) return looper.send(found.stored.thread, text, images);
      const first = (async () => {
        const stored: Stored = {
          thread: crypto.randomUUID(),
          at: new Date().toISOString(),
          order: ++top,
        };
        // Its entry first: a record with no entry would be a conversation nobody can find.
        await store.set({ key: entryKey(caller), value: stored });
        const held = hold(caller, stored);
        try {
          return await looper.send(stored.thread, text, images);
        } catch (error) {
          // One its first message didn't begin is no conversation.
          const said = await looper.page(stored.thread, undefined, 1).catch(() => undefined);
          if (said?.messages.length === 0) {
            conversations.delete(caller);
            byThread.delete(held.stored.thread);
            await store.delete({ key: entryKey(caller) }).catch(() => {});
          }
          throw error;
        }
      })();
      beginning.set(caller, first);
      try {
        return await first;
      } finally {
        if (beginning.get(caller) === first) beginning.delete(caller);
      }
    },
    /** The caller's conversation's messages; the person may read anyone's. */
    async history({ with: party, before, limit }: Input<"history">, caller: string) {
      const of = party ?? caller;
      if (of !== caller && caller !== PERSON)
        throw new Refused("forbidden", "Only the person reads another's conversation.");
      const held = (await load()).get(of);
      if (!held) return { messages: [], more: false };
      return looper.page(held.stored.thread, before, limit ?? PAGE);
    },
    /** What the agent is doing now. */
    state: stateNow,
    /**
     * The conversations after `before` in the list, the one a message was last sent in first: the
     * person's every one, anyone else's only their own.
     */
    async list({ before, limit = PAGE }: Input<"list">, caller: string) {
      const found = await load();
      const mark = before === undefined ? undefined : found.get(before);
      if (before !== undefined && !mark) return { conversations: [], more: false };
      const rest = [...found.values()]
        .filter(
          (held) =>
            (caller === PERSON || held.with === caller) &&
            (!mark || held.stored.order < mark.stored.order),
        )
        .sort((a, b) => b.stored.order - a.stored.order);
      return { conversations: rest.slice(0, limit).map(entryOf), more: rest.length > limit };
    },
  };
  // Each caller has its own conversation with the agent: the Hub names who calls.
  exports.chat.implement({
    send: (input, { caller }) => chats.send(input, caller),
    history: (input, { caller }) => chats.history(input, caller),
    state: () => chats.state(),
    list: (input, { caller }) => chats.list(input, caller),
  });
  return {
    /** Settles once the conversations are read: the looper reads nothing before. */
    ready: load,
    // Who its worker is told a message is from: anyone but the person, by their id.
    speaker: (thread: string) => {
      const party = byThread.get(thread)?.with;
      return party === PERSON ? undefined : (party ?? "a party it doesn't know");
    },
    out,
    /** The thread of the conversation with `party`, if there is one, once they are read. */
    threadOf: (party: string) => conversations.get(party)?.stored.thread,
    /**
     * Settles once the conversations are read, if they are being, then once `between` has, then
     * once every entry being written is.
     */
    async settled(between: () => Promise<unknown>) {
      await loaded?.catch(() => undefined);
      await between();
      await writing;
    },
  };
}
