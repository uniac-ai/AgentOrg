// The coordinator's Hub, opened in its home in this process: the Actors an earlier release left are
// closed first, then the Hub opens and listens on loopback, and its address is written in the home.
import { chmodSync, existsSync, mkdirSync, renameSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { Hub, HubState, listen } from "@agentorg/hub";
import { llmSession, PERSON } from "@agentorg/interfaces";
import { describeInterface } from "@agentorg/sdk";
import { homeRefusal } from "./home.js";

/** A model's reply can take minutes; every other interface keeps the Hub's own limit. */
export const HUB_OPTIONS = {
  answerTimeoutsMs: { [describeInterface(llmSession).id]: 10 * 60_000 },
};

/**
 * Close every Actor that runs a package, as an earlier release's do: the programs replace them.
 * Before the Hub opens. Each stays listed as closed; the files it left in the home stay too, unread.
 */
function closePackageActors(home: string) {
  if (!existsSync(join(home, "hub.db"))) return;
  const state = HubState.open(home);
  try {
    for (const { actorId, package: from, state: now } of state.actors())
      if (now !== "closed" && from !== "external" && from !== "builtin")
        state.closeActor(PERSON, actorId);
  } finally {
    state.close();
  }
}

/** Write a file only its owner reads, all at once. */
function writePrivate(file: string, text: string) {
  writeFileSync(`${file}.tmp`, text, { mode: 0o600 });
  renameSync(`${file}.tmp`, file);
  chmodSync(file, 0o600);
}

/** The Hub, open and listening: what the gateway is handed, and closes when it stops. */
export interface OpenHub {
  hub: Hub;
  /** Where external Actors reach the Hub, as the home's `url` file says. */
  hubUrl: string;
  /** Stop listening at `hubUrl`. */
  closeListener: () => Promise<void>;
}

/**
 * Open the Hub in `home`, in this process: the Actors an earlier release left running there are
 * closed before it opens, and once it listens on loopback its address is written to the home's
 * `url`.
 */
export async function openHub(options: { home: string }): Promise<OpenHub> {
  return openCheckedHub(options.home);
}

// Private to startup. Check the resolved, suitable home before the first write.
export async function openCheckedHub(
  directory: string,
  check?: (home: string) => undefined,
): Promise<OpenHub> {
  const home = resolve(directory);
  const refusal = homeRefusal(home);
  if (refusal) throw new Error(refusal);
  check?.(home);
  mkdirSync(home, { recursive: true, mode: 0o700 });
  closePackageActors(home);
  const hub = Hub.open(home, HUB_OPTIONS);
  const listener = await listen(hub, {}).catch((error) => {
    hub.close();
    throw error;
  });
  writePrivate(join(home, "url"), `${listener.url}\n`);
  return { hub, hubUrl: listener.url, closeListener: () => listener.close() };
}
