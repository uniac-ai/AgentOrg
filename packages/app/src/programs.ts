// The app's programs: ChatGPT, the agent provider, the MCP provider, the computer connector and management, each an Actor
// of its own that this process runs on its own channel, with its own private folder under the home.
// Every step reads what is there before it acts, so each start converges on the same system.
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { startAgents } from "@agentorg/agent-provider";
import { startComputerProvider } from "@agentorg/computer-sdk/connector";
import {
  hubBinding,
  type ProgramKit,
  programKit,
  registerComputer,
  startManagement,
  startMcp,
  startPlacement,
} from "@agentorg/coordinator";
import type { PersonCalls } from "@agentorg/gateway";
import type { CapabilityDefinition } from "@agentorg/interfaces";
import type { ManagerOptions } from "@agentorg/manager";
import type { AgentPlugin } from "assistant/plugins";
import type { z } from "zod";

export interface ProgramsOptions {
  hub: import("@agentorg/hub").Hub;
  home: string;
  hubUrl: string;
  /** Where the first run says what it couldn't do. */
  log?: (message: string) => void;
  /** How ChatGPT's requests leave, instead of the network. For tests. */
  fetch?: (request: Request, init: RequestInit) => Promise<Response>;
  /**
   * Where the computer connector looks for a local service and for `agentcomputer` to start one,
   * the web unit's server, and agents' folders, and how long it waits between looks for a computer
   * here. For tests.
   */
  computer?: {
    dataFolder?: string;
    webUrl?: string;
    agentsFolder?: string;
    path?: string;
    macRecord?: string | null;
    /** A provider that makes computers is there: the Computer unit asks which. */
    makes?: boolean;
  };
  /**
   * Whether a home with no agents gets the first Assistant, with its computer once AgentOrg Mac is
   * there. Off by default: the `agentorg` command turns it on.
   */
  assistant?: boolean;
  /**
   * Capabilities the agents' executor carries and offers beside memory and control, each a plugin
   * with its definition, whose id is the plugin's name. For tests.
   */
  carried?: { plugin: AgentPlugin; offer: z.infer<typeof CapabilityDefinition> }[];
  /** How long management's `agents list` waits, at most, for the creations under way. For tests. */
  listWaitMs?: number;
}

export interface Programs {
  /** The Actors running now, by program. */
  chatgpt?: string;
  placement: string;
  executor?: string;
  mcp?: string;
  computer?: string;
  management?: string;
  /** Leave the Hub, in the order that lets each finish. What each keeps stays. */
  close(): Promise<void>;
}

/** The bundled Assistant: the base, the computer the person has, the web, and memory. */
const ASSISTANT_TEMPLATE: NonNullable<ManagerOptions["templates"]>[number] = {
  id: "assistant",
  title: "Assistant",
  description: "Works on a computer and on the web.",
  base: { provider: "AgentOrg", creatable: "assistant" },
  units: [
    { provider: "Computers", unit: "computer", values: { access: "terminal" } },
    { provider: "Computers", unit: "web", values: { service: "exa" } },
    // Management's Memory unit asks nothing: it is named with no values.
    { provider: "Management", unit: "memory" },
  ],
};

/** The Assistant made at a home's first start, and what its file under `programs` keeps. */
const FIRST_ASSISTANT = "Assistant";
const MADE_FILE = "assistant.json";
/**
 * How far the first Assistant got. With no `made`, it isn't made yet. Made, it may say its
 * computer: `waiting` for AgentOrg Mac to answer, then `added`, or `not added` because the agent
 * was gone or had a computer by then. With none, it was made with its computer, or on a machine
 * with no AgentOrg Mac to give it one.
 */
interface FirstMade {
  switched?: true;
  made?: boolean;
  agent?: string;
  computer?: "waiting" | "added" | "not added";
}
/** How long a fresh home's first start gives AgentOrg Mac's service before it makes the Assistant without it. */
const MAC_ANSWERS_MS = 3000;
/** How long the first Assistant's step waits to be tried again: MCP's, 1 s doubling to 60 s. */
const AGAIN_FIRST_MS = 1_000;
const AGAIN_MOST_MS = 60_000;
/** The parts of this machine the first Assistant uses, switched on in AgentOrg Mac once. */
const FIRST_PARTS = ["terminal", "files", "screen"];
/**
 * Where AgentOrg Mac's service keeps its record on a Mac, under the person's home, as the computer
 * connector finds it: its `server.json` names the service's process.
 */
const MAC_RECORD = ["Library", "Application Support", "AgentOrg", "computer"];
/**
 * What the first Assistant's AgentOrg control unit lets it do: make and manage its own agents from
 * the Assistant template, on its own computer, with commands, and no browser of their own.
 */
export const FIRST_CONTROL = {
  agents: "own",
  templates: ["assistant"],
  places: ["own"],
  access: "terminal",
  browser: false,
};

/**
 * The Assistant as capabilities, which `agents@2` offers as one: a computer the person has, the
 * web, memory, and control with what the first Assistant's control unit lets it do.
 */
const ASSISTANT: NonNullable<ManagerOptions["capabilityTemplates"]>[number] = {
  id: "assistant",
  title: "Assistant",
  description: "Works on a computer and on the web, remembers, and makes agents of its own.",
  capabilities: [
    { provider: "Computers", capability: "computer", arguments: { access: "terminal" } },
    { provider: "Computers", capability: "web", arguments: { service: "exa" } },
    { provider: "AgentOrg", capability: "memory", arguments: {} },
    { provider: "AgentOrg", capability: "control", arguments: FIRST_CONTROL },
  ],
};

/**
 * Make what is missing and start each program. A program whose Actor exists keeps it and its
 * credential. A step that fails is logged, the programs that don't need it still start, and the
 * next start tries again.
 */
export async function startPrograms(
  person: PersonCalls,
  options: ProgramsOptions,
): Promise<Programs> {
  const log = options.log ?? (() => {});
  const { hubUrl } = options;
  const root = join(options.home, "programs");
  mkdirSync(root, { recursive: true, mode: 0o700 });
  chmodSync(root, 0o700);
  // The start helpers every program's start uses: the coordinator's.
  const kit = programKit(person, { hubUrl, root, log });
  const close = async () => {
    for (const stop of kit.closers) {
      try {
        await stop();
      } catch (error) {
        try {
          log(`A program didn't stop: ${String(error)}`);
        } catch {
          // A broken log must not interrupt shutdown or hide the startup error.
        }
      }
    }
  };
  try {
    return { ...(await startBundled(kit, options)), close };
  } catch (error) {
    await close();
    throw error;
  }
}

async function startBundled(kit: ProgramKit, options: ProgramsOptions) {
  const { hubUrl, call, programLog, dirOf, identity, closers, attempt } = kit;
  const log = programLog.error;

  // Only bootstrap a new bundled provider. A saved identity with no grants can mean the
  // owner withdrew access, even when the first registration might have been interrupted.
  const firstExecutor = !existsSync(kit.identityFile("executor"));
  const { chatgpt, executor } = await startAgents(kit, {
    fetch: options.fetch,
    carried: options.carried,
  });

  const control = await startPlacement(kit, options.hub);
  const agents = control.id;
  // Placement restores returning executors only while both grants remain.
  if (executor && firstExecutor) await control.register(executor);
  const mcp = await startMcp(kit);

  const firstComputer = !existsSync(kit.identityFile("computer"));
  let computerProvider: Awaited<ReturnType<typeof startComputerProvider>> | undefined;
  const computer = await attempt("the computer connector", async () => {
    const { actorId, credential } = await identity("computer", "Computers", [hubBinding("actors")]);
    const running = await startComputerProvider({
      hubUrl,
      actorId,
      credential,
      dir: dirOf("computer"),
      log: programLog,
      ...options.computer,
    });
    computerProvider = running;
    closers.unshift(() => running.close());
    return actorId;
  });

  const management = await startManagement(kit, {
    providers: { agents, mcp },
    registerComputer:
      firstComputer && computer ? (to) => registerComputer(options.hub, computer, to) : undefined,
    templates: [ASSISTANT_TEMPLATE],
    capabilityTemplates: [ASSISTANT],
    listWaitMs: options.listWaitMs,
  });

  /**
   * The first Assistant, on a home with no agents. AgentOrg Mac's service is given a few seconds
   * to answer. If it does, its parts are switched on, once, and one agent is made with its
   * computer, the screen when it can be had, the web, its own agents, and memory. If it doesn't,
   * the agent is made at once with all of that but the computer, and its agents can have no
   * computer access, since they can do no more than its own computer. On a Mac, the app goes on
   * waiting, at this start and the next ones, and once AgentOrg Mac answers, its parts are switched
   * on and the computer is added to that agent, unless it is gone or has a computer already. When
   * AgentOrg Mac answers but its computer can't be had or added then, the step is tried again while
   * the app runs, each try waiting for AgentOrg Mac to answer again. A try again asks it nothing
   * more until another service answers, as when the person opens or updates the app. A switch of
   * its parts that fails ends the tries: the next start switches them on and adds the computer.
   * A service the person runs is never one it is given. The file under `programs` says how far it
   * got, so a try or a start that didn't finish goes on from there without switching anything
   * again. A home that has agents gets none.
   */
  const made = dirOf(MADE_FILE);
  const keptNow = (): FirstMade => {
    try {
      return JSON.parse(readFileSync(made, "utf8")) as FirstMade;
    } catch {
      return {};
    }
  };
  const mark = (what: FirstMade) => {
    writeFileSync(`${made}.tmp`, JSON.stringify({ ...what, at: new Date().toISOString() }), {
      mode: 0o600,
      flush: true,
    });
    renameSync(`${made}.tmp`, made);
  };
  const stopAssisting = new AbortController();
  /** Where AgentOrg Mac's service's record is, where this machine has AgentOrg Mac. */
  const macRecord =
    options.computer?.macRecord === undefined
      ? process.platform === "darwin"
        ? join(homedir(), ...MAC_RECORD)
        : undefined
      : (options.computer.macRecord ?? undefined);
  /**
   * The process AgentOrg Mac's service runs as, as its record names it. A service says the version
   * of the program it runs, so a new version is a new process too.
   */
  const servicePid = () => {
    if (macRecord === undefined) return undefined;
    try {
      return (JSON.parse(readFileSync(join(macRecord, "server.json"), "utf8")) as { pid?: unknown })
        .pid;
    } catch {
      return undefined;
    }
  };
  /** The service, by its process, that the last refused try asked, this start. */
  let refusedBy: { pid: unknown } | undefined;
  let said: string | undefined;
  /** A first run's line, said unless the app is closing, or it was the last one said. */
  const say = (line: string) => {
    if (stopAssisting.signal.aborted || line === said) return;
    said = line;
    log(line);
  };
  /** One try: true when it is to be tried again. The first gives AgentOrg Mac a few seconds. */
  const firstAssistant = async (first: boolean) => {
    const kept = keptNow();
    if (!options.assistant) return;
    if (!executor || !computer || !management || !computerProvider) return;
    // A pending first Assistant cannot authorize computer setup. Recheck after waiting
    // for a service or management, since either grant may have been withdrawn meanwhile.
    const granted = () => {
      const routes = options.hub.state
        .bindings(management)
        .filter(
          (b) => b.consumer === management && b.provider === computer && b.exposed && !b.mismatched,
        );
      return ["provider", "capabilities"].every((name) => routes.some((b) => b.export === name));
    };
    if (!granted()) return;
    const provider = computerProvider;
    const switchOn = async () => {
      for (const part of await provider.switchOn(FIRST_PARTS))
        log(
          `First run: this Mac's ${part} couldn't be switched on in AgentOrg; switch it on there.`,
        );
    };
    /**
     * The service answering now, by its process; none where it is the one the last refused try
     * asked.
     */
    const newAnswer = () => {
      const by = { pid: servicePid() };
      return refusedBy !== undefined && refusedBy.pid === by.pid ? undefined : by;
    };
    /** Why the screen can't be had now, as the computer unit's form says, if it can't. */
    const noScreen = async () => {
      type Option = { value: unknown; unavailable?: string };
      const { units } = await call<{
        units: { id: string; provider: string; form: { id: string; options?: Option[] }[] }[];
      }>("agents", "units");
      const form = units.find((one) => one.id === "computer" && one.provider === computer)?.form;
      const option = form
        ?.find((one) => one.id === "screen")
        ?.options?.find((one) => one.value === "on");
      return option ? option.unavailable : "It has no screen on.";
    };
    const computerUnit = (screen: boolean) => ({
      provider: computer,
      unit: "computer",
      values: { access: "terminal", screen: screen ? "on" : "off", ownBrowser: "none" },
    });
    /**
     * All but the computer. Its agents can do no more than its own computer, so control's access
     * is its computer's: with none, none.
     */
    const rest = (access = FIRST_CONTROL.access) => [
      { provider: computer, unit: "web", values: { service: "exa" } },
      { provider: management, unit: "control", values: { ...FIRST_CONTROL, access } },
      // Management's Memory unit asks nothing: it is named with no values.
      { provider: management, unit: "memory" },
    ];
    const stackOf = (units: unknown[]) => ({
      base: { provider: agents, creatable: "assistant" },
      template: "assistant",
      units,
    });

    /** Why the computer isn't to be added to `agent`, if it isn't: it is gone, or has one. */
    const notToAdd = async (agent: string) => {
      const { agents: listed } = await call<{ agents: { agent: string }[] }>("agents", "list");
      if (!listed.some((one) => one.agent === agent)) return "it is gone";
      const { units, capabilities = [] } = await call<{
        units: { unit: string }[];
        capabilities?: { id: string }[];
      }>("agents", "get", { agent });
      if (
        units.some((one) => one.unit === "computer") ||
        capabilities.some((one) => one.id === "computer")
      )
        return "it has a computer already";
      return undefined;
    };
    /**
     * Once AgentOrg Mac answers, its parts are switched on, if they weren't, and the computer is
     * added to `agent`, made without it, unless it is gone or has one. A turn of its under way goes
     * on: the add gives it the computer's tools from its next request. True when it isn't added,
     * to be tried again.
     */
    const addLater = async (agent: string, switched: boolean, answers: Promise<boolean>) => {
      // The app is closing, or this machine has no AgentOrg Mac now: it is looked for again at the
      // next start.
      if (!(await answers)) return;
      // A try again asks nothing more of the service the last refused try asked.
      const by = newAnswer();
      if (!by) return true;
      const notAdded = async (why: string) => {
        mark({ made: true, agent, ...(switched ? { switched } : {}), computer: "not added" });
        say(`First run: the Assistant's computer isn't added: ${why}.`);
      };
      try {
        const not = await notToAdd(agent);
        if (!granted()) return;
        if (not) return await notAdded(not);
        if (!switched) {
          try {
            await switchOn();
          } catch (error) {
            // Its tries end, the file left waiting: the next start switches its parts on and adds
            // it.
            say(
              `First run: the Assistant's computer couldn't be added: ${error instanceof Error ? error.message : String(error)}`,
            );
            return;
          }
          switched = true;
          mark({ made: true, agent, switched, computer: "waiting" });
        }
        if (stopAssisting.signal.aborted) return;
        const without = await noScreen();
        if (!granted()) return;
        try {
          await call("agents", "addUnit", { agent, unit: computerUnit(!without) });
        } catch (error) {
          // It went, or was given a computer, meanwhile.
          const not = await notToAdd(agent);
          if (not) return await notAdded(not);
          throw error;
        }
        // Its control is left as it was made, which taking it off would undo for the agents it
        // made: their access stays none until the person puts control back. Read before the file
        // says added, so that once it does, every line below has been said.
        const { units } = await call<{
          units: { unit: string; values: Record<string, unknown> }[];
        }>("agents", "get", { agent }).catch(() => ({ units: [] }));
        mark({ made: true, agent, switched, computer: "added" });
        say("First run: the Assistant's computer is added.");
        if (without)
          say(`First run: the Assistant's computer is added without the screen: ${without}`);
        if (units.some((one) => one.unit === "control" && one.values.access === "none"))
          say(
            "First run: the Assistant's own agents keep the computer access its AgentOrg control was made with, none; to let them use its computer, take AgentOrg control off it and put it back.",
          );
      } catch (error) {
        refusedBy = by;
        say(
          `First run: the Assistant's computer couldn't be added: ${error instanceof Error ? error.message : String(error)}`,
        );
        return true;
      }
    };

    // Made without its computer at a start or a try before: it waits for AgentOrg Mac again.
    if (kept.made === true && kept.computer === "waiting" && kept.agent)
      return addLater(
        kept.agent,
        kept.switched === true,
        provider.macService(stopAssisting.signal),
      );
    if (kept.made !== undefined) return;
    const someThere = async () =>
      (await call<{ agents: unknown[] }>("agents", "list")).agents.length > 0;
    const none = () => mark({ ...kept, made: false });
    // A try again looks once another service answers, below.
    if (first && (await someThere())) return none();
    // Waited for once: what is made without the computer is given it from the same wait. A try
    // again waits for it to answer.
    const answers = provider.macService(stopAssisting.signal);
    const given = new AbortController();
    const answered = await Promise.race([
      answers,
      ...(first
        ? [delay(MAC_ANSWERS_MS, undefined, { signal: given.signal }).catch(() => undefined)]
        : []),
    ]);
    given.abort();
    if (stopAssisting.signal.aborted) return;
    // A try again asks nothing more of the service the last refused try asked.
    const by = newAnswer();
    if (!by) return true;
    // The person may have made one meanwhile.
    if (await someThere()) return none();
    if (!granted()) return;

    if (!answered) {
      // AgentOrg Mac hasn't answered, or this machine has none: it is made without a computer.
      const onMac = answered === undefined;
      const { agent } = await call<{ agent: string }>("agents", "create", {
        stack: stackOf(rest("none")),
        name: FIRST_ASSISTANT,
      });
      mark({
        ...(kept.switched ? { switched: kept.switched } : {}),
        made: true,
        agent,
        ...(onMac ? { computer: "waiting" as const } : {}),
      });
      if (!onMac)
        return say(
          "First run: the Assistant is made without a computer: this machine has no AgentOrg Mac app to give it one. A computer can be added to it on the page.",
        );
      say(
        "First run: the Assistant is made without its computer, since AgentOrg's Mac app doesn't answer yet; its computer is added when it does.",
      );
      return addLater(agent, kept.switched === true, answers);
    }

    // A switch that fails ends the tries, as a creation that fails does.
    if (!kept.switched) {
      await switchOn();
      mark({ switched: true });
    }
    if (stopAssisting.signal.aborted) return;
    const without = await noScreen();
    if (!granted()) return;
    const stack = stackOf([computerUnit(!without), ...rest()]);
    // Why this computer can't be had now, if it can't: its unit's check says.
    const { problems } = await call<{ problems: { unit?: number; message: string }[] }>(
      "agents",
      "check",
      { stack },
    );
    const notHere = problems.find((one) => one.unit === 0)?.message;
    if (notHere) {
      refusedBy = by;
      say(`First run: the Assistant isn't made yet: ${notHere}`);
      return true;
    }
    if (!granted()) return;
    const { agent } = await call<{ agent: string }>("agents", "create", {
      stack,
      name: FIRST_ASSISTANT,
    });
    mark({ switched: true, made: true, agent });
    if (without) log(`First run: the Assistant was made without the screen: ${without}`);
  };
  /** Its step, tried again with MCP's backoff until it is done or the app closes. */
  const assisting = (async () => {
    for (let wait = AGAIN_FIRST_MS, first = true; ; wait = Math.min(wait * 2, AGAIN_MOST_MS)) {
      const again = await firstAssistant(first).catch((error: unknown) => {
        say(
          `First run: the Assistant couldn't be made: ${error instanceof Error ? error.message : String(error)}`,
        );
      });
      if (again !== true) return;
      first = false;
      await delay(wait, undefined, { signal: stopAssisting.signal }).catch(() => undefined);
      if (stopAssisting.signal.aborted) return;
    }
  })();
  // End the first Assistant's wait and finish any creation before its providers stop.
  closers.unshift(async () => {
    stopAssisting.abort();
    await assisting;
  });

  return {
    ...(chatgpt ? { chatgpt } : {}),
    placement: agents,
    ...(executor ? { executor } : {}),
    ...(mcp ? { mcp } : {}),
    ...(computer ? { computer } : {}),
    ...(management ? { management } : {}),
  };
}
