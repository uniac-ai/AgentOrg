// The private owner picker issues one opaque provider reference for each live
// Mac and assignment. Only the real provider and unit enter management records.
import { PERSON, type Unit } from "@agentorg/interfaces";
import { Refused } from "@agentorg/sdk";
import type { z } from "zod";
import type { Records } from "./records.js";

export const folderSlot = "work_folder";
export const folderUnit = "work-folder";
export type FolderSetup = {
  folders: { provider: string; name: string }[];
  held?: { instance: string; name: string; available: boolean };
};
export interface FolderDirectory {
  assignment(agent: string): AbortSignal | undefined;
  providers(): { root: string; name: string; signal: AbortSignal }[];
  setup(read: (agent: string) => FolderSetup): void;
  root(actor: string): string | undefined;
  held(root: string, child: string, agent: string, slot: string): boolean;
}

export function workFolder(unit: z.infer<typeof Unit>) {
  const { gives } = unit;
  const [link] = gives.slots;
  return (
    unit.id === folderUnit &&
    unit.title === "Agent work folder" &&
    unit.once &&
    !unit.capability &&
    !unit.form.length &&
    !unit.needs.length &&
    !gives.results.length &&
    !gives.skills.length &&
    !gives.surfaces?.length &&
    !gives.views?.length &&
    gives.slots.length === 1 &&
    link &&
    "name" in link &&
    link.name === folderSlot
  );
}

export function denied(): never {
  throw new Refused("forbidden", "This computer cannot act for that agent or connection.");
}

type Choice = { provider: string; name: string; root: string; agent: string; signal: AbortSignal };
export function folderChoices(scope: FolderDirectory, records: z.infer<typeof Records>) {
  const offered = new WeakMap<AbortSignal, Choice[]>();
  scope.setup((agent) => {
    const record = records.agents[agent];
    if (!record || !Object.hasOwn(records.agents, agent)) denied();
    const held = record.units.find((unit) => scope.root(unit.provider));
    const assignment = scope.assignment(agent);
    if (held) {
      const child = held.connections[0]?.connection;
      const mac = scope.providers().find((one) => one.root === held.provider);
      return {
        folders: [],
        held: {
          instance: held.instance,
          name: mac?.name ?? "Unavailable Mac",
          available: !!child && scope.held(held.provider, child, agent, folderSlot),
        },
      };
    }
    if (!assignment) return { folders: [] };
    const previous = offered.get(assignment);
    const current = scope.providers().map((mac) => {
      const prior = previous?.find(
        (one) => one.agent === agent && one.signal === mac.signal && one.name === mac.name,
      );
      return prior ?? { ...mac, agent, provider: `folder_${crypto.randomUUID()}` };
    });
    offered.set(assignment, current);
    return { folders: current.map(({ provider, name }) => ({ provider, name })) };
  });

  return (agent: string, caller: string, provider: string) => {
    if (scope.root(provider)) denied();
    if (!provider.startsWith("folder_")) return;
    const assignment = scope.assignment(agent);
    if (caller !== PERSON || !assignment) denied();
    const choice = offered
      .get(assignment)
      ?.find((one) => one.agent === agent && one.provider === provider);
    if (!choice) denied();
    const check = () => {
      if (
        choice.signal.aborted ||
        assignment.aborted ||
        scope.assignment(agent) !== assignment ||
        !offered.get(assignment)?.includes(choice) ||
        !scope
          .providers()
          .some(
            (mac) =>
              mac.signal === choice.signal && mac.name === choice.name && mac.root === choice.root,
          )
      )
        denied();
    };
    check();
    return { root: choice.root, check, consume: () => offered.delete(assignment) };
  };
}
