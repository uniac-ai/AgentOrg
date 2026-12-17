import {
  closeSync,
  constants,
  fstatSync,
  fsyncSync,
  lstatSync,
  openSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import type { Hub } from "@agentorg/hub";
import { PERSON } from "@agentorg/interfaces";
import { type ComputerScope, localReservation } from "./computer-scope.js";
import type { ProgramKit } from "./programs.js";

type StartComputer = (input: {
  hubUrl: string;
  actorId: string;
  credential: string;
  signal: AbortSignal;
  ready(caller?: string): boolean;
}) => Promise<{ close(): Promise<void> }>;

export interface LocalComputer {
  activate(start: StartComputer, signal: AbortSignal): Promise<void>;
  withdraw(): Promise<void>;
}
const unavailable = () =>
  new Error("The local computer identity or approval could not be verified.");

// Never substitute an orphan file, a new key for an existing reservation or a
// swapped file during hello. Keep the evidence on either side of a failed commit.
function identity(hub: Hub, file: string, scope: ComputerScope) {
  const { state } = hub;
  const kept = state.reservedActor(localReservation);
  if (!kept) {
    if (lstatSync(file, { throwIfNoEntry: false })) throw unavailable();
    state.createStagedActor(PERSON, { name: "Computer", initialize: true }, (key) => {
      state.reserveActorRoot(PERSON, key.actorId, localReservation);
      scope.registration.prepare(key.actorId);
      const fd = openSync(file, "wx", 0o600);
      try {
        writeFileSync(fd, JSON.stringify(key));
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
    });
  } else if (state.bindings(kept).length && !scope.granted(kept)) throw unavailable();

  const actorId = state.reservedActor(localReservation);
  if (!actorId || hub.connected(actorId)) throw unavailable();
  const original = lstatSync(file, { bigint: true });
  const read = () => {
    const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = fstatSync(fd, { bigint: true });
      if (
        !stat.isFile() ||
        stat.nlink !== 1n ||
        stat.mode & 0o077n ||
        stat.size > 8192n ||
        stat.ino !== original.ino ||
        stat.dev !== original.dev ||
        stat.ctimeNs !== original.ctimeNs
      )
        throw unavailable();
      const key = JSON.parse(readFileSync(fd, "utf8"));
      if (
        key.actorId !== actorId ||
        typeof key.credential !== "string" ||
        !state.authenticate(actorId, key.credential)
      )
        throw unavailable();
      return key.credential as string;
    } finally {
      closeSync(fd);
    }
  };
  return { actorId, read };
}

/** Private to the running desktop. Installing the control performs no enrollment.
 * Stopping the connector ends its grants to agents, without replacing its identity. */
export function localComputer(
  hub: Hub,
  kit: Pick<ProgramKit, "dirOf" | "hubUrl" | "closers">,
  scope: ComputerScope,
): LocalComputer {
  let active: (() => Promise<void>) | undefined;
  let closed = false;
  const withdraw = async () => active?.();
  kit.closers.unshift(async () => {
    closed = true;
    await withdraw();
  });

  async function activate(start: StartComputer, owner: AbortSignal) {
    if (closed || active || owner.aborted) throw unavailable();
    let key: ReturnType<typeof identity>;
    let credential: string;
    try {
      key = identity(hub, kit.dirOf("computer.identity"), scope);
      credential = key.read();
    } catch {
      throw unavailable();
    }
    const { actorId } = key;
    const controller = new AbortController();
    const { signal } = controller;
    const revokeAdmission = hub.allowLocalFamily(actorId);
    let unwatch: (() => void) | undefined;
    const ready = (caller?: string) =>
      !signal.aborted &&
      (caller === undefined || caller === scope.manager) &&
      scope.registration.ready(actorId);
    const launched = Promise.resolve().then(() => {
      if (signal.aborted) throw unavailable();
      return start({ hubUrl: kit.hubUrl, actorId, credential, signal, ready });
    });
    let closing: Promise<void> | undefined;
    const stop = () => {
      if (closing) return closing;
      owner.removeEventListener("abort", lost);
      unwatch?.();
      revokeAdmission();
      closing = launched
        .then(
          (connector) => connector.close(),
          () => {},
        )
        .then(() => {
          active = undefined;
        });
      controller.abort();
      if (unwatch) scope.retire(actorId);
      return closing;
    };
    const lost = () => {
      void stop().catch(() => {});
    };
    active = stop;
    owner.addEventListener("abort", lost, { once: true });
    try {
      await launched;
      if (signal.aborted || key.read() !== credential) throw unavailable();
      scope.registration.register(actorId);
      unwatch = scope.authority.observe(actorId, lost);
      if (!ready()) throw unavailable();
    } catch {
      await stop().catch(() => {});
      throw unavailable();
    }
  }
  return { activate, withdraw };
}
