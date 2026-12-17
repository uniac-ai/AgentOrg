// A desktop root holds only this restricted hubActors export. Management, not
// the connector, selects the target and issues the one child for each request.
import type { hubActors, unitProvider } from "@agentorg/interfaces";
import type { Export, Slot } from "@agentorg/sdk";
import type { z } from "zod";
import {
  denied,
  type FolderDirectory,
  folderUnit as folder,
  folderChoices,
  folderSlot as slot,
} from "./folders.js";
import type { Records } from "./records.js";

type Actors = Slot<typeof hubActors>["call"];
type Applied = Awaited<ReturnType<Slot<typeof unitProvider>["call"]["apply"]>>;
type Serial = <T>(key: string, run: () => Promise<T>) => Promise<T>;
export interface ComputerAuthority extends FolderDirectory {
  ready(root: string): boolean;
  actor(id: string): Awaited<ReturnType<Actors["get"]>>;
  create(root: string, agent: string, name: string): Awaited<ReturnType<Actors["create"]>>;
  close(root: string, child: string): void;
  release(root: string, child: string, agent: string, remove: () => Promise<void>): Promise<void>;
  compatible(child: string): boolean;
  grant(child: string, to: string, slot: string, save: () => void): void;
  observe(root: string, retire: () => void): () => void;
}

type Request = {
  agent: string;
  child?: string;
  issuing: boolean;
  identified: boolean;
  committed: boolean;
  check(): void;
  consume(): void;
};

export function computerAccess(scope: ComputerAuthority, records: z.infer<typeof Records>) {
  const requests = new Map<string, Request>();
  const removing = new Set<string>();
  const family = scope.root;
  const select = folderChoices(scope, records);
  const available = (actor: string) => !family(actor) || scope.ready(actor);

  const actors: Parameters<Export<typeof hubActors>["implement"]>[0] = {
    list: denied,
    get({ actorId }, { caller }) {
      if (!scope.ready(caller) || !scope.assignment(actorId)) denied();
      const record = records.agents[actorId];
      if (!record) denied();
      const request = requests.get(caller);
      if (request?.issuing && request.agent === actorId) {
        request.check();
        request.identified = true;
      } else if (
        !record.units.some(
          (item) =>
            item.provider === caller &&
            item.unit === folder &&
            item.connections.some(
              (c) =>
                c.slot === slot &&
                !removing.has(c.connection) &&
                scope.held(caller, c.connection, actorId, slot),
            ),
        )
      )
        denied();
      return scope.actor(actorId);
    },
    create({ name, bindings }, { caller }) {
      const request = requests.get(caller);
      if (!request?.issuing || !request.identified || request.child || bindings) denied();
      request.check();
      const child = scope.create(caller, request.agent, name);
      request.child = child.actorId;
      return child;
    },
    close({ actorId }, { caller }) {
      if (
        !scope.ready(caller) ||
        actorId === caller ||
        family(actorId) !== caller ||
        (requests.get(caller)?.child !== actorId && !removing.has(actorId))
      )
        denied();
      scope.close(caller, actorId);
      return {};
    },
  };

  async function remove(provider: string, agent: string, id: string, work: () => Promise<void>) {
    if (id === provider || family(id) !== provider || removing.has(id)) denied();
    removing.add(id);
    try {
      await scope.release(provider, id, agent, work);
    } finally {
      removing.delete(id);
    }
  }

  // Observe before either queue. Re-exposure cannot revive a queued approval.
  async function run<T>(
    ref: string,
    agent: string,
    caller: string,
    serial: Serial,
    work: (provider: string) => Promise<T>,
  ) {
    const choice = select(agent, caller, ref);
    if (!choice) return work(ref);
    const { root: provider, check: current } = choice;
    const record = records.agents[agent];
    if (!record) denied();
    let retired = false;
    function check() {
      current();
      if (retired || records.agents[agent] !== record || !scope.ready(provider)) denied();
    }
    check();
    const request: Request = {
      agent,
      check,
      consume: choice.consume,
      issuing: false,
      identified: false,
      committed: false,
    };
    const stop = scope.observe(provider, () => {
      retired = true;
    });
    try {
      return await serial(`computer:${provider}`, async () => {
        check();
        requests.set(provider, request);
        try {
          return await work(provider);
        } finally {
          requests.delete(provider);
          if (request.child && !request.committed) scope.close(provider, request.child);
        }
      });
    } finally {
      stop();
    }
  }

  function begin(provider: string, agent: string) {
    if (!family(provider)) return;
    const request = requests.get(provider);
    if (!request || request.agent !== agent || request.issuing || request.child) denied();
    request.check();
    request.issuing = true;
    return {
      accept(reply: Applied) {
        request.issuing = false;
        request.check();
        const [link] = reply.connections;
        if (
          !request.child ||
          !link ||
          reply.connections.length !== 1 ||
          reply.capability ||
          reply.results.length ||
          link.connection !== request.child ||
          reply.instance === request.child ||
          link.slot !== slot ||
          family(request.child) !== provider ||
          !scope.compatible(request.child)
        )
          denied();
        for (const record of Object.values(records.agents))
          if (
            record.units.some(
              (u) => u.provider === provider && u.providerInstance === reply.instance,
            )
          )
            denied();
      },
      commit(save: () => void) {
        request.check();
        const child = request.child;
        if (!child || request.issuing || request.committed || requests.get(provider) !== request)
          denied();
        // Grant, verify and save without yielding. A failed save fences this
        // exact child before any asynchronous rollback or tool dispatch.
        try {
          scope.grant(child, agent, slot, save);
          request.committed = true;
          request.consume();
        } catch (error) {
          scope.close(provider, child);
          throw error;
        }
      },
    };
  }

  function exclude(actor: string) {
    if (family(actor)) denied();
  }

  return { actors, available, begin, exclude, family, held: scope.held, remove, run };
}

export type ComputerAccess = ReturnType<typeof computerAccess>;
export type ComputerRequest = ReturnType<ComputerAccess["begin"]>;
