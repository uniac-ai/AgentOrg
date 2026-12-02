/**
 * How long a person's call is asked again while it can still go through. As the app starts on a
 * home an older version made, the person joins first and management last, and management
 * declares its version as it joins: a moment, a few seconds on a slow machine. Past this, the
 * person at the terminal hears what the Hub said.
 */
const BOUND_MS = 30_000;
/** The pause before asking again: the first, doubled each time up to the longest. */
const FIRST_PAUSE_MS = 250;
const LONGEST_PAUSE_MS = 2_000;

/** A call as the person: its result, or what it was refused with, thrown. */
export type Ask = (slot: string, method: string, input: unknown) => Promise<unknown>;

const later = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** The Hub's refusal of a call through a binding whose two ends declare different versions. */
const atAnotherVersion = (error: unknown): boolean =>
  typeof error === "object" &&
  error !== null &&
  (error as { name?: unknown }).name === "Refused" &&
  (error as { code?: unknown }).code === "version_mismatch";

/**
 * Whether the person's slot is bound, at another version, to a program that connects itself and
 * hasn't yet: the Hub holds the version it declared when it last joined, and it declares its own
 * as it joins. A provider that is connected, or the hub itself, already declares what it declares.
 */
async function yetToJoin(ask: Ask, slot: string): Promise<boolean> {
  const { bindings } = (await ask("bindings", "list", { actor: "person" })) as {
    bindings: { consumer: string; slot: string; provider: string; mismatched?: true }[];
  };
  const binding = bindings.find((one) => one.consumer === "person" && one.slot === slot);
  if (!binding?.mismatched) return false;
  const provider = (await ask("actors", "get", { actorId: binding.provider })) as {
    package: string;
    connected: boolean;
  };
  return provider.package === "external" && !provider.connected;
}

/**
 * One call as the person. Refused as at another version while the slot's provider is yet to join,
 * it is asked again after a pause, 250 ms doubling to 2 s, for `bound` at most; past that, the last
 * refusal is thrown. Any other error is thrown at once, and so is that refusal once the provider
 * has joined, after one more try: it may have joined just after the refusal.
 */
export async function waited(
  ask: Ask,
  { slot, method, input }: { slot: string; method: string; input: unknown },
  bound = BOUND_MS,
): Promise<unknown> {
  const end = performance.now() + bound;
  let joined = false;
  for (let pause = FIRST_PAUSE_MS; ; pause = Math.min(pause * 2, LONGEST_PAUSE_MS)) {
    try {
      return await ask(slot, method, input);
    } catch (error) {
      if (joined || !atAnotherVersion(error) || performance.now() >= end) throw error;
      try {
        joined = !(await yetToJoin(ask, slot));
      } catch {
        // What can't be read can't show the refusal passing: it stands.
        throw error;
      }
      if (!joined) await later(Math.max(0, Math.min(pause, end - performance.now())));
    }
  }
}
