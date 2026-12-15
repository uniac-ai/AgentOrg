// The start of the programs the coordinator runs, each an Actor of its own on its own channel, with
// its own private folder under the home's `programs`: the kit every program's start uses, and the
// starts of the MCP provider and of management.
import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { PersonCalls } from "@agentorg/gateway";
import type { BindingRecord } from "@agentorg/hub";
import { type ManagerOptions, startManager } from "@agentorg/manager";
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
  const personSlot = async (slot: string, provider: string, exported: string) => {
    if ((await personBindings()).some((binding) => binding.slot === slot)) return;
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
    authority?: ManagerOptions["authority"];
    registerComputer?: (management: string) => void;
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
    // Each provider is connected to management before management starts, so it has them from its
    // first moment: on the first start after a provider's export changed its contract, the Hub
    // has dropped what was exposed of it. One still there is given back as it is.
    for (const provider of [agents, mcp])
      if (provider)
        await attempt("connecting a provider to management", () =>
          call("grants", "expose", { provider, export: "provider", to: actorId }),
        );
    // Management mounts both local execution plugins and remote capabilities.
    const exposeCapabilities = (provider: string) =>
      attempt("connecting a provider's capabilities to management", () =>
        call("grants", "expose", { provider, export: "capabilities", to: actorId }),
      );
    if (agents) await exposeCapabilities(agents);
    if (registerComputer)
      await attempt("connecting the computer to management", async () => registerComputer(actorId));
    if (mcp) await exposeCapabilities(mcp);
    // Management outlasts the providers at the end.
    const running = await startManager({
      authority: options.authority,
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
    // Placement aggregates several executors behind one capability provider. Re-read
    // its offers even when that provider itself never went away.
    kit.offersChanged = running.refreshOffers;
    closers.push(() => running.close());
    for (const [slot, exported] of [
      ["agents", "agents"],
      ["creation", "creation"],
      ["connections", "connections"],
      ["skills", "skills"],
    ] as const)
      await personSlot(slot, actorId, exported);
    // Its agents@2, exposed to the person beside agents@1 until the page moves to it.
    await call("grants", "expose", {
      provider: actorId,
      export: "agents2",
      to: "person",
      as: "agents2",
    });
    const bindings = await kit.personBindings();
    for (const slot of ["agents", "creation"]) {
      const route = bindings.find((binding) => binding.slot === slot);
      if (
        !route ||
        route.provider !== actorId ||
        route.export !== slot ||
        route.interface !== `${slot}@1` ||
        route.exposed ||
        route.mismatched
      )
        throw new Error("The person's management route conflicts with an existing grant.");
    }
    kit.provideManagement?.(actorId);
    kit.catalogChanged?.();
    return actorId;
  });
}
