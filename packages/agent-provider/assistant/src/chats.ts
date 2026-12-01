/**
 * The agent's loops: the looper over the agent's store, its model and what its capabilities give a
 * request, whose threads are the agent's conversations. What is kept of a conversation beside its
 * record, and who it is with, is the conversations' own, which are handed in; the looper's calls by
 * thread are handed back to them.
 */
import type { kv } from "@agentorg/interfaces";
import {
  type Call,
  type Conversed,
  createLooper,
  type FilesOf,
  forget,
  type Item,
  type LooperOut,
  type Store as LooperStore,
  type Model,
  type Part,
  Refusal,
  type Retry,
  type Summarize,
  type Tool,
} from "@agentorg/looper";
import { type Log, Refused, type Slot } from "@agentorg/sdk";
import { relayed } from "./shapes.js";
import type { Heard, Life } from "./substrate.js";

type Store = Slot<typeof kv>["call"];

/**
 * The looper's keys in the agent's store. A conversation's entry names its thread, and a thread's
 * record is where a chat's has always been, under `chat/<thread>/`; anything else the looper
 * keeps is under `loop/`. A list is of one or of the other, never across both. What the store refuses, the looper
 * is told as its own refusal.
 */
const THREADS = "thread/";
const CHATS = "chat/";
const REST = "loop/";
const toStore = (key: string) =>
  key.startsWith(THREADS) ? CHATS + key.slice(THREADS.length) : REST + key;
const fromStore = (key: string) =>
  key.startsWith(CHATS) ? THREADS + key.slice(CHATS.length) : key.slice(REST.length);
function forLooper(store: Store): LooperStore {
  return {
    get: ({ key }) => relayed(store.get({ key: toStore(key) })),
    set: ({ key, value }) => relayed(store.set({ key: toStore(key), value })),
    delete: ({ key }) => relayed(store.delete({ key: toStore(key) })),
    async list({ prefix = "", after, limit }) {
      const page = await relayed(
        store.list({
          prefix: toStore(prefix),
          ...(after === undefined ? {} : { after: toStore(after) }),
          ...(limit === undefined ? {} : { limit }),
        }),
      );
      return {
        keys: page.keys.map(fromStore),
        next: page.next === null ? null : fromStore(page.next),
      };
    },
  };
}
/**
 * The looper as the conversations call it: every call into it passes here. What the looper
 * refuses is refused as the conversation's, and what the store refused comes back as the store's
 * own error.
 */
function forChats<T extends object>(looper: T): T {
  const outward = (error: unknown): never => {
    if (!(error instanceof Refusal)) throw error;
    throw error.cause ?? new Refused(error.code, error.message);
  };
  return new Proxy(looper, {
    get(target, name, receiver) {
      const member: unknown = Reflect.get(target, name, receiver);
      if (typeof member !== "function") return member;
      return (...given: unknown[]) => {
        try {
          const result: unknown = member.apply(target, given);
          return result instanceof Promise ? result.catch(outward) : result;
        } catch (error) {
          return outward(error);
        }
      };
    },
  });
}
/** The looper's key of a thread's record, in the agent's store. */
const recordKey = (thread: string) => `${CHATS}${encodeURIComponent(thread)}/`;

/**
 * The file a call read or changed, by its `path`, for a summary of a work's earlier steps to list,
 * by the tool's name: any slot's `read` reads it, and its `edit` changes it, as the computer's
 * file tools do.
 */
export const filesOf: FilesOf = (call) => {
  const tool = /__(read|edit)$/.exec(call.name)?.[1];
  if (!tool) return undefined;
  let path: unknown;
  try {
    path = (JSON.parse(call.arguments) as { path?: unknown } | null)?.path;
  } catch {
    return undefined;
  }
  if (typeof path !== "string" || !path) return undefined;
  return tool === "read" ? { read: [path] } : { changed: [path] };
};

export function createChats(options: {
  store: Store;
  /**
   * The agent's model, and what a request to it says and offers, as its looper asks for them;
   * `voice` is the agent's own instructions, which each conversation's own loop speaks as.
   */
  model: Model;
  /** Read once a turn; a conversation's own loop says which conversation. */
  request(conversation?: Conversed): Promise<{
    instructions: string | readonly Part[];
    tools: Tool[];
    model?: string | undefined;
    voice?: string | undefined;
    blocks?: readonly Part[] | undefined;
  }>;
  /**
   * Run at each model request its loops make, with what it is about to send as its input: what
   * it gives is sent. A conversation's own loop says which conversation.
   */
  pass?(input: Item[], conversation?: Conversed): Item[];
  /** Whether the agent is stopped when its conversations are first held. */
  stopped: boolean;
  /** A stopped turn: end what its calls left running (see the looper's `stopGroup`). */
  stopGroup?(group: string): Promise<unknown>;
  /**
   * What summarizes a work's earlier steps once they are past the budget, read each time a summary
   * is due: with none, nothing is summarized, and what is over the budget is cut.
   */
  summarizer?(): Summarize | undefined;
  /** What it says of the agent's work. */
  emit: {
    /** What a piece of the agent's work did changed. */
    worked(): void;
  };
  /**
   * The agent's conversations, whose threads its loops are, as their own part gives them: the
   * looper reads nothing before they are read, and tells them what it says of their threads.
   */
  chat: {
    /** Settles once they are read. */
    ready(): Promise<unknown>;
    /** Who its worker is told a message said in `thread` is from: none for the person. */
    speaker(thread: string): string | undefined;
    /** What the looper says of their threads, and whether the agent is working. */
    out: Required<Pick<LooperOut, "message" | "delta" | "progress" | "working" | "failed">>;
    /** The thread of the conversation with `party`, if there is one, once they are read. */
    threadOf(party: string): string | undefined;
    /**
     * Settles once they are read, if they are being, then once `between` has, then once every
     * entry of theirs being written is.
     */
    settled(between: () => Promise<unknown>): Promise<unknown>;
  };
  /**
   * Its plugins, told of its life: the turns and summaries of its work and of each conversation's
   * own loop, and its going idle.
   */
  life?(event: Life, heard?: Heard): void;
  log: Log;
}) {
  const { store, chat, emit, log } = options;
  /** `inner`, each call made once the conversations are read: the looper reads nothing before. */
  const afterLoad = (inner: LooperStore): LooperStore => {
    const after =
      <A, R>(call: (input: A) => Promise<R>) =>
      async (input: A) => {
        await chat.ready();
        return call(input);
      };
    return {
      get: after(inner.get),
      set: after(inner.set),
      delete: after(inner.delete),
      list: after(inner.list),
    };
  };
  /** The agent's loops: a conversation is the looper's thread its entry names. */
  const looper = forChats(
    createLooper({
      store: afterLoad(forLooper(store)),
      model: options.model,
      request: options.request,
      ...(options.pass ? { pass: options.pass } : {}),
      out: {
        message: chat.out.message,
        delta: chat.out.delta,
        progress: chat.out.progress,
        working(on) {
          chat.out.working(on);
          if (!on) options.life?.("idle");
        },
        life: ({ event, ...heard }) => options.life?.(event, heard),
        failed: chat.out.failed,
        worked: () => emit.worked(),
      },
      stopped: options.stopped,
      ...(options.stopGroup ? { stopGroup: options.stopGroup } : {}),
      speaker: chat.speaker,
      files: filesOf,
      ...(options.summarizer ? { summarizer: options.summarizer } : {}),
      // Each conversation has the agent's own loop, which every message there reaches first: the
      // agent alone, doing the work itself.
      conversations: "alone",
      log,
    }),
  );

  return {
    /**
     * The looper's calls by thread, for the agent's conversations: what it refuses is refused as
     * theirs.
     */
    send: looper.send,
    answer: looper.answer,
    page: looper.page,
    /**
     * Delete `threads`' records, with the pieces of work that followed only them: not held until
     * the conversations are read, as the looper's own calls are, since an upgrade runs while they
     * are being read.
     */
    forget: (threads: string[]) => forget(forLooper(store), threads),
    recordKey,
    /**
     * The record of one of the agent's conversations, by its loop, from its start: its entries
     * after the entry `after`, oldest first, as many as `limit`, each by its id and its words;
     * and whether more follow. Refused `unknown` for a conversation the agent doesn't have.
     */
    async read(loop: Conversed, after: string | undefined, limit: number) {
      await chat.ready();
      if (chat.threadOf(loop.with) !== loop.id)
        throw new Refused("unknown", "The agent has no such conversation.");
      return looper.read(loop.id, after, limit);
    },
    /**
     * Stop the agent: its turns are cut, and none starts until it is started. A call already
     * running finishes first, so this answers when nothing more will be written. Its
     * conversations stay as they are, to be read.
     */
    stop: () => looper.stop(),
    start: () => looper.start(),
    /** Go on with what was cut off when the agent last ran, each once: turns, and messages waiting. */
    async resume() {
      // The conversations first: an upgrade is done before the looper reads, and what a turn says
      // moves its conversation in the list.
      await chat.ready();
      await looper.resume();
    },
    /**
     * Close for good: its turns are cut, and none starts after. They stay marked, as do messages
     * no work has taken, so the engine that opens this store next goes on with them.
     */
    close: () => looper.close(),
    /** Settles when every piece of work's latest turn has written all it will. */
    settled: () => chat.settled(() => looper.settled()),
    /** Streamed text of the model request running now. */
    delta(requestId: string, text: string, call?: Call) {
      looper.delta(requestId, text, call);
    },
    /** The model request `requestId` is being tried again: which retry begins when. */
    retrying(requestId: string, retry: Retry) {
      looper.retrying(requestId, retry);
    },
    /** While the main loop's model request is being tried again: which retry begins when. */
    mainRetrying: () => looper.mainRetrying(),
    /**
     * The agent's pieces of work, most recently active first, those last active before `before`
     * when it is given, each with its latest entries.
     */
    async works(limit: number, entries: number, before?: string) {
      await chat.ready();
      return looper.works(limit, entries, before);
    },
    /** One piece of work's entries, before the entry `before`. */
    async entries(work: string, before: string | undefined, limit: number) {
      await chat.ready();
      return looper.entries(work, before, limit);
    },
  };
}
