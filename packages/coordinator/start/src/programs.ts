// The start of the programs the coordinator runs, each an Actor of its own on its own channel, with
// its own private folder under the home's `programs`: the kit every program's start uses, and the
// starts of the MCP provider and of management.
import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { PersonCalls } from "@agentorg/gateway";
import type { BindingRecord } from "@agentorg/hub";
import { type ManagerOptions, prepareManager } from "@agentorg/manager";
import { startMcpProvider } from "@agentorg/mcp";
import type { Log } from "@agentorg/sdk";

/** The Hub's exports each program holds. */
export const hubBinding = (name: string) => ({ slot: name, provider: "hub", export: name });
interface Identity {
  actorId: string;
  credential: string;
}
type Actor = { actorId: string; state: string };

/** What every program's start uses, on the person's side, for one start of the programs. */
export type ProgramKit = ReturnType<typeof programKit>;

/**
 * The kit for one start of the programs: the person's calls, the programs' log, each program's
 * folder and Actor under `root`, the person's slots, the closers in the order that lets each
 * finish, and a step that is logged when it fails.
 */
export function programKit(
  person: PersonCalls,
  given: {
    hubUrl: string;
    root: string;
    log: (message: string) => void;
    catalogChanged?: () => void;
    provideManagement?: (actorId: string) => void;
  },
) {
  const { hubUrl, root, log } = given;
  const call = <T>(slot: string, method: string, input: unknown = {}) =>
    person.call(slot, method, input) as Promise<T>;
  const programLog: Log = {
    info() {},
    warn() {},
    error: (message) => log(message),
  };
  const dirOf = (name: string) => join(root, name);
  const first = new Set<string>();

  /** The program's Actor: the one kept for it unless that is closed, or a new one. */
  const identity = async (
    name: string,
    title: string,
    bindings: { slot: string; provider: string; export: string }[],
  ): Promise<Identity> => {
    const file = dirOf(`${name}.identity`);
    let missing = false;
    let kept: Identity | undefined;
    try {
      kept = JSON.parse(readFileSync(file, "utf8")) as Identity;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      missing = true;
    }
    if (kept) {
      const { actors } = await call<{ actors: Actor[] }>("actors", "list");
      const { actorId } = kept;
      if (actors.some((actor) => actor.actorId === actorId && actor.state !== "closed"))
        return kept;
    }
    const made = await call<Identity>("actors", "create", { name: title, bindings });
    writeFileSync(`${file}.tmp`, JSON.stringify(made), { mode: 0o600, flush: true });
    renameSync(`${file}.tmp`, file);
    // A replacement for a closed actor also gets a new ID, but had a saved identity.
    if (missing) first.add(made.actorId);
    return made;
  };
  const personBindings = async () => {
    const { bindings } = await call<{ bindings: BindingRecord[] }>("bindings", "list", {
      actor: "person",
    });
    return bindings.filter((binding) => binding.consumer === "person");
  };
  /** Bind the person's `slot` to `export` of `provider`, unless it is bound already. */
  const personSlot = async (
    slot: string,
    provider: string,
    exported: string,
    check?: () => void,
  ) => {
    if ((await personBindings()).some((binding) => binding.slot === slot)) return;
    check?.();
    await call("grants", "bind", { consumer: "person", slot, provider, export: exported });
  };
  const closers: (() => Promise<void>)[] = [];
  const attempt = async <T>(what: string, run: () => Promise<T>): Promise<T | undefined> => {
    try {
      return await run();
    } catch (error) {
      log(
        `First run: ${what} didn't work: ${error instanceof Error ? error.message : String(error)}`,
      );
      return undefined;
    }
  };
  return {
    offersChanged: () => {},
    catalogChanged: given.catalogChanged,
    provideManagement: given.provideManagement,
    personBindings,
    hubUrl,
    call,
    programLog,
    dirOf,
    identity,
    firstIdentity: (actorId: string) => first.has(actorId),
    personSlot,
    closers,
    attempt,
  };
}

/** Start the MCP provider: its Actor, or none if it didn't start. */
export function startMcp(kit: ProgramKit): Promise<string | undefined> {
  const { hubUrl, programLog, dirOf, identity, closers, attempt } = kit;
  return attempt("the MCP provider", async () => {
    const { actorId, credential } = await identity("mcp", "Local", [hubBinding("actors")]);
    const running = await startMcpProvider({
      hubUrl,
      actorId,
      credential,
      dir: dirOf("mcp"),
      log: programLog,
    });
    closers.unshift(() => running.close());
    return actorId;
  });
}

/**
 * Start management, with the providers that started, its templates, and how long its `agents list`
 * waits, at most, for the creations under way: its Actor, or none if it didn't start.
 */
export function startManagement(
  kit: ProgramKit,
  options: {
    providers: { agents?: string; mcp?: string };
    managerFor: (actor: string, credential: string) => NonNullable<ManagerOptions["authority"]>;
    registerComputer?: (management: string) => void;
    computers?: (management: string) => ManagerOptions["computers"];
    templates: NonNullable<ManagerOptions["templates"]>;
    capabilityTemplates: NonNullable<ManagerOptions["capabilityTemplates"]>;
    listWaitMs?: number;
  },
): Promise<string | undefined> {
  const { hubUrl, call, programLog, dirOf, identity, personSlot, closers, attempt } = kit;
  const { agents, mcp } = options.providers;
  const { registerComputer, templates, capabilityTemplates } = options;
  return attempt("management", async () => {
    const { actorId, credential } = await identity("management", "Management", [
      hubBinding("actors"),
      hubBinding("grants"),
      hubBinding("bindings"),
    ]);
    const authority = options.managerFor(actorId, credential);
    if (authority.provider !== agents) throw new Error("The agent provider does not match.");
    const prepared = await prepareManager({
      authority,
      computers: options.computers?.(actorId),
      hubUrl,
      actorId,
      credential,
      dir: dirOf("management"),
      log: programLog,
      templates,
      capabilityTemplates,
      catalogChanged: kit.catalogChanged,
      ...(options.listWaitMs === undefined ? {} : { listWaitMs: options.listWaitMs }),
    });
    try {
      // Recreate only the existing internal links. The computer retains its own
      // registration lifecycle. Both placement exports are required at hello.
      const expose = async (provider: string, name: string) => {
        prepared.check();
        const link = () => call("grants", "expose", { provider, export: name, to: actorId });
        if (provider === agents) await link();
        else await attempt("connecting a provider to management", link);
      };
      await expose(agents, "provider");
      if (mcp) await expose(mcp, "provider");
      await expose(agents, "capabilities");
      if (registerComputer) {
        prepared.check();
        await attempt("connecting the computer to management", async () =>
          registerComputer(actorId),
        );
      }
      if (mcp) await expose(mcp, "capabilities");
      await prepared.connect();
      for (const [slot, exported] of [
        ["agents", "agents"],
        ["creation", "creation"],
        ["connections", "connections"],
        ["skills", "skills"],
      ] as const) {
        prepared.check();
        await personSlot(slot, actorId, exported, prepared.check);
      }
      prepared.check();
      // Its agents@2, exposed to the person beside agents@1 until the page moves to it.
      await call("grants", "expose", {
        provider: actorId,
        export: "agents2",
        to: "person",
        as: "agents2",
      });
      // Activation checks the live person routes together with the placement links.
      const running = prepared.start();
      kit.offersChanged = running.refreshOffers;
      // Management outlasts the providers at the end.
      closers.push(() => running.close());
    } finally {
      await prepared.close();
    }
    kit.provideManagement?.(actorId);
    kit.catalogChanged?.();
    return actorId;
  });
}
