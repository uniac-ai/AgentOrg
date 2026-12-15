// Desktop identities only. Hub issues each key once. AgentData records the exact
// pending actor before the private file is flushed and the Hub actor commits.
import {
  closeSync,
  fsyncSync,
  lstatSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { basename } from "node:path";
import type { HubState } from "@agentorg/hub";
import { PERSON } from "@agentorg/interfaces";
import type { AgentData, LocalSetup } from "./data.js";
import type { ProgramKit } from "./programs.js";

type Key = "chatgpt" | "executor";
const refused = () => new Error("The local provider identity could not be verified.");

function present(file: string) {
  const stat = lstatSync(file, { throwIfNoEntry: false });
  if (!stat) return false;
  if (!stat.isFile() || stat.nlink !== 1 || stat.mode & 0o077 || stat.size > 8192) throw refused();
  return true;
}

function flush(root: string) {
  const fd = openSync(root, "r");
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

export function localIdentity(
  state: HubState,
  data: Pick<AgentData, "localSetup" | "stageLocal">,
  dirOf: ProgramKit["dirOf"],
): {
  receipt: LocalSetup;
  identity: ProgramKit["identity"];
  check(chatgpt: string, executor: string): void;
  accountEmpty(): boolean;
} {
  const root = dirOf("");
  const path = (key: Key) => dirOf(`${key}.identity`);
  const pendingPath = (key: Key, id: string) => {
    if (!/^[a-zA-Z0-9_-]+$/.test(id)) throw refused();
    return `${path(key)}.${id}.pending`;
  };
  function verified(file: string, id?: string) {
    if (!present(file)) throw refused();
    try {
      const { actorId, credential } = JSON.parse(readFileSync(file, "utf8"));
      if (
        typeof actorId === "string" &&
        actorId !== PERSON &&
        typeof credential === "string" &&
        (id === undefined || id === actorId) &&
        state.authenticate(actorId, credential)
      )
        return { actorId, credential };
    } catch {
      // Never include the contents of an identity file in a diagnostic.
    }
    throw refused();
  }

  const receipt = data.localSetup() ?? begin();
  if ((receipt.executor && !receipt.chatgpt) || (receipt.executor && receipt.pending))
    throw refused();
  if (receipt.phase === "preparing") {
    const files = new Set(["chatgpt"]);
    for (const key of ["chatgpt", "executor"] as const) {
      if (receipt[key]) files.add(basename(path(key)));
    }
    if (receipt.pending) {
      const key = receipt.chatgpt ? "executor" : "chatgpt";
      files.add(basename(path(key)));
      files.add(basename(pendingPath(key, receipt.pending)));
    }
    if (readdirSync(root).some((file) => !files.has(file))) throw refused();
  } else if (receipt.phase !== "complete" || !receipt.chatgpt || !receipt.executor) throw refused();
  function begin(): LocalSetup {
    const next: LocalSetup = { chatgpt: null, executor: null, pending: null, phase: "preparing" };
    if (readdirSync(root).length) {
      // A pre-journal pair can return, but cannot authorize initialization.
      next.chatgpt = verified(path("chatgpt")).actorId;
      next.executor = verified(path("executor")).actorId;
      if (next.chatgpt === next.executor) throw refused();
      next.phase = "complete";
    }
    data.stageLocal(next);
    return next;
  }
  function stage(next: LocalSetup) {
    data.stageLocal(next, receipt);
    Object.assign(receipt, next);
  }
  const accountEmpty = () => {
    const account = dirOf("chatgpt");
    const dir = lstatSync(account, { throwIfNoEntry: false });
    if (!dir) return true;
    if (!dir.isDirectory() || dir.mode & 0o077) throw refused();
    return readdirSync(account).length === 0;
  };
  const seen = new Set<Key>();
  const identity: ProgramKit["identity"] = async (key, name) => {
    if (
      (key !== "chatgpt" && key !== "executor") ||
      seen.has(key) ||
      (key === "executor" && !seen.has("chatgpt"))
    )
      throw refused();
    seen.add(key);
    const file = path(key);
    const id = receipt[key];
    if (id) return verified(file, id);
    if (receipt.phase !== "preparing" || !accountEmpty()) throw refused();

    let pending = receipt.pending;
    // Closed actors have rows. Only an interrupted issuance has no row at all.
    if (pending && !state.actors().some((actor) => actor.actorId === pending)) {
      if (present(file)) throw refused();
      const unused = pendingPath(key, pending);
      if (present(unused)) unlinkSync(unused);
      pending = null;
    }
    if (!pending) {
      if (present(file)) throw refused();
      pending = state.createStagedActor(PERSON, { name, initialize: true }, (made) => {
        stage({ ...receipt, pending: made.actorId });
        writeFileSync(pendingPath(key, made.actorId), JSON.stringify(made), {
          flag: "wx",
          mode: 0o600,
          flush: true,
        });
        flush(root);
      }).actorId;
    }
    const temporary = pendingPath(key, pending);
    if (!present(file)) {
      verified(temporary, pending);
      renameSync(temporary, file);
    } else if (present(temporary)) throw refused();
    const current = verified(file, pending);
    flush(root);
    stage({ ...receipt, [key]: pending, pending: null });
    return current;
  };
  function check(chatgpt: string, executor: string) {
    if (
      seen.size !== 2 ||
      chatgpt === executor ||
      receipt.pending ||
      chatgpt !== receipt.chatgpt ||
      executor !== receipt.executor
    )
      throw refused();
    verified(path("chatgpt"), chatgpt);
    verified(path("executor"), executor);
  }
  return { receipt, identity, check, accountEmpty };
}
