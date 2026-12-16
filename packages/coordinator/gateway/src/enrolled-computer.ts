import type { Hub } from "@agentorg/hub";
import { PERSON } from "@agentorg/interfaces";
import { type ComputerRecord, type Devices, denied, hash } from "./devices.js";

/** Only the coordinator can install the restricted actors slot and validate the role pair. */
export interface Computer {
  prepare(root: string): void;
  register(root: string): void;
  ready(root: string): boolean;
  setup?(agent: string): {
    folders: { provider: string; name: string }[];
    held?: { instance: string; name: string; available: boolean };
  };
}

/** One in-memory attempt per enrolled root, bound to the exact authenticated provider channel.
 * The reservation survives restart. Neither a challenge nor an active child survives disconnect. */
export function enrolledComputers(
  hub: Hub,
  devices: Devices,
  policy: () => Computer | undefined,
  admit: (actor: string, leased: boolean) => boolean,
  now: () => number,
) {
  const { state } = hub;
  type Attempt = { channel: object; nonce?: string; expires: number; active?: true };
  const attempts = new Map<string, Attempt>();
  const reservation = (id: string, origin: string) =>
    hash(JSON.stringify([devices.identity, origin, id]));
  function verify({ id, actorId }: ComputerRecord, origin: string) {
    if (
      state.reservedActor(reservation(id, origin)) !== actorId ||
      state.actorRoot(actorId) !== actorId
    )
      throw denied();
  }
  for (const root of devices.computers()) verify(root, root.origin);
  for (const row of devices.providers())
    if (row.role === "pending" && row.computer) verify(row.computer, row.origin);

  function issue(id: string, name: string, approved: Computer) {
    return state.createStagedActor(PERSON, { name, initialize: true }, ({ actorId }) => {
      state.reserveActorRoot(PERSON, actorId, reservation(id, devices.origin));
      approved.prepare(actorId);
    });
  }
  function dormant(record: ComputerRecord, approved?: Computer) {
    verify(record, devices.origin);
    const root = record.actorId;
    if (
      !approved ||
      approved !== policy() ||
      state.actor(root).state === "closed" ||
      state.bindings(root).length ||
      state.slotCount(root)
    )
      throw denied();
  }

  function allows(root: string, actor: string) {
    const approved = policy();
    if (
      !approved ||
      !devices
        .computers()
        .some(
          (row) =>
            row.origin === devices.origin &&
            row.actorId === root &&
            state.actor(root).state !== "closed",
        )
    )
      return false;
    if (actor === root) return true;
    const attempt = attempts.get(root);
    return (
      !!attempt?.active &&
      hub.admitted(root, admit) === attempt.channel &&
      state.isChildActor(root, actor) &&
      approved.ready(root)
    );
  }
  function challenge(root: string, nonce: string, expires: number) {
    const previous = attempts.get(root);
    if (previous && (!previous.nonce || previous.expires > now())) throw denied();
    const channel = hub.admitted(root, admit);
    if (!channel || !allows(root, root)) throw denied();
    attempts.set(root, { nonce, channel, expires });
  }
  function activate(root: string, credential: string, nonce: string) {
    const approved = policy();
    const proof = attempts.get(root);
    if (
      !approved ||
      !proof ||
      proof.nonce !== nonce ||
      proof.expires <= now() ||
      !state.authenticate(root, credential)
    )
      throw denied();
    const current = () =>
      attempts.get(root) === proof &&
      policy() === approved &&
      allows(root, root) &&
      hub.admitted(root, admit) === proof.channel;
    if (!current()) throw denied();
    // No retry on this channel, including a failed grant or a lost final response.
    delete proof.nonce;
    state.closeActorChildren(PERSON, root);
    if (!current()) throw denied();
    approved.register(root);
    const route = state.binding(root, "actors");
    if (
      !current() ||
      !approved.ready(root) ||
      !route ||
      route.exposed ||
      route.mismatched ||
      route.export !== "computerActors"
    )
      throw denied();
    proof.active = true;
    return { manager: route.provider };
  }
  function lost(root: string) {
    if (!attempts.delete(root)) return;
    try {
      state.closeActorChildren(PERSON, root);
    } catch {
      // Admission is already closed. A later activation must successfully sweep prior children.
    }
  }
  function retire(root: ComputerRecord) {
    state.closeActorFamily(PERSON, root.actorId);
    attempts.delete(root.actorId);
  }
  function watch() {
    const stop = hub.onDisconnected(lost);
    return () => {
      stop();
      for (const root of attempts.keys()) lost(root);
    };
  }
  return { issue, dormant, allows, challenge, activate, retire, watch };
}
