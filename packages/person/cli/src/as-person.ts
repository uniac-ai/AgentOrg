import { readFileSync } from "node:fs";
import { join } from "node:path";
import { NotConnected, OutcomeUnknown, Refused } from "@agentorg/sdk";
import { openChannel } from "@agentorg/sdk/client";
import { waited } from "./wait.js";

const write = (stream: NodeJS.WriteStream, text: string) => stream.write(`${text}\n`);

/**
 * Act as the person, with the Hub home's address and person-credential, when no app answers: one
 * call through one of its hub slots, its result printed as JSON. A refusal that can still go through
 * is waited through, for `bound` at most: the person's command gives none, a test a shorter one.
 */
export async function asPerson(
  home: string,
  { slot, method, input }: { slot: string; method: string; input: unknown },
  bound?: number,
): Promise<void> {
  const read = (file: string, what: string) => {
    try {
      return readFileSync(join(home, file), "utf8").trim();
    } catch {
      write(process.stderr, `No ${what} in ${home}. Is a Hub running there (agentorg hub)?`);
      process.exit(1);
    }
  };
  const hubUrl = read("url", "Hub address");
  const credential = read("person-credential", "person credential");
  try {
    // Never take over: a channel the person already has (the shell, at step 4) stays. Another
    // agentorg command holds it only briefly, so a refusal is retried for a moment first.
    let channel: Awaited<ReturnType<typeof openChannel>> | undefined;
    for (let wait = 50; !channel; wait *= 2)
      try {
        channel = await openChannel({ hubUrl, actorId: "person", credential, replace: false });
      } catch (error) {
        if (!(error instanceof Refused && error.code === "connected") || wait > 1600) throw error;
        await new Promise((resolve) => setTimeout(resolve, wait));
      }
    try {
      const result = await waited(channel.call.bind(channel), { slot, method, input }, bound);
      write(process.stdout, JSON.stringify(result, null, 2));
    } finally {
      channel.close();
    }
  } catch (error) {
    if (error instanceof Refused && error.code === "connected")
      write(
        process.stderr,
        "Something else holds the person's channel to this Hub (another program, or an agentorg command still running), so this command won't take it over. Run it again once that one is done.",
      );
    else if (error instanceof Refused)
      write(process.stderr, `Refused (${error.code}): ${error.message}`);
    else if (error instanceof NotConnected || error instanceof OutcomeUnknown)
      write(process.stderr, `${error.name}: ${error.message}`);
    else throw error;
    process.exit(1);
  }
}
