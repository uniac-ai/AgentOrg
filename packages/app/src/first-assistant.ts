import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { ComputerProvider } from "@agentorg/computer-sdk/connector";
import type { ProgramKit } from "@agentorg/coordinator";
import type { creation } from "@agentorg/interfaces";
import type { z } from "zod";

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

interface FirstAssistantOptions {
  agents: string;
  executor: string;
  computer: string;
  management: string;
  provider: Pick<ComputerProvider, "macService" | "switchOn">;
  macRecord?: string | null;
  dirOf: ProgramKit["dirOf"];
  call: ProgramKit["call"];
  log(line: string): void;
  signal: AbortSignal;
  executorReady(): Promise<boolean>;
  computerReady(): boolean;
}

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

// Run in the background. The app aborts waits and lets any operation already started finish
// before stopping the providers. Saved progress says what finished, never what is allowed now.
export async function runFirstAssistant(options: FirstAssistantOptions) {
  const { agents, computer, management, provider, dirOf, call, log, signal } = options;
  const live = () => !signal.aborted && options.computerReady();
  // A check may await existing discovery. Cancel only that wait, never an in-flight creation.
  async function ready() {
    if (!live()) return false;
    let cancel!: () => void;
    const stopped = new Promise<false>((resolve) => {
      cancel = () => resolve(false);
    });
    signal.addEventListener("abort", cancel);
    try {
      return (await Promise.race([options.executorReady(), stopped])) && live();
    } finally {
      signal.removeEventListener("abort", cancel);
    }
  }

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
  /** Where AgentOrg Mac's service's record is, where this machine has AgentOrg Mac. */
  const macRecord =
    options.macRecord === undefined
      ? process.platform === "darwin"
        ? join(homedir(), ...MAC_RECORD)
        : undefined
      : (options.macRecord ?? undefined);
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
    if (signal.aborted || line === said) return;
    said = line;
    log(line);
  };

  const switchOn = async () => {
    for (const part of await provider.switchOn(FIRST_PARTS))
      log(`First run: this Mac's ${part} couldn't be switched on in AgentOrg; switch it on there.`);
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

  // A waiting Assistant may have been removed or given a computer in the meantime.
  async function addLater(agent: string, switched: boolean, answers: Promise<boolean>) {
    if (!(await answers) || !(await ready())) return;
    const by = newAnswer();
    if (!by) return true;
    const notAdded = (why: string) => {
      mark({ made: true, agent, ...(switched ? { switched } : {}), computer: "not added" });
      say(`First run: the Assistant's computer isn't added: ${why}.`);
      return false;
    };
    const stillNeeded = async () => {
      const { agents: listed } = await call<{ agents: { agent: string }[] }>("agents", "list");
      if (!(await ready())) return false;
      if (!listed.some((one) => one.agent === agent)) return notAdded("it is gone");
      const { units, capabilities = [] } = await call<{
        units: { unit: string }[];
        capabilities?: { id: string }[];
      }>("agents", "get", { agent });
      if (!(await ready())) return false;
      if (
        units.some((one) => one.unit === "computer") ||
        capabilities.some((one) => one.id === "computer")
      )
        return notAdded("it has a computer already");
      return true;
    };
    try {
      if (!(await stillNeeded())) return;
      if (!switched) {
        try {
          await switchOn();
        } catch (error) {
          // Keep the waiting record. The next start may try the switch again.
          say(`First run: the Assistant's computer couldn't be added: ${message(error)}`);
          return;
        }
        switched = true;
        mark({ made: true, agent, switched, computer: "waiting" });
        if (!(await ready())) return;
      }
      const without = await noScreen();
      // The owner could have removed the agent or supplied its computer during setup.
      if (!(await ready()) || !(await stillNeeded())) return;
      try {
        await call("agents", "addUnit", { agent, unit: computerUnit(!without) });
      } catch (error) {
        if (!(await ready()) || !(await stillNeeded())) return;
        throw error;
      }
      // Leave the existing control unit and the access of its own agents unchanged.
      const { units } = (await ready())
        ? await call<{ units: { unit: string; values: Record<string, unknown> }[] }>(
            "agents",
            "get",
            { agent },
          ).catch(() => ({ units: [] }))
        : { units: [] };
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
      say(`First run: the Assistant's computer couldn't be added: ${message(error)}`);
      return true;
    }
  }

  // A new home waits briefly. After that the same service wait can complete the computer later.
  async function attempt(first: boolean) {
    const kept = keptNow();
    if (kept.made !== undefined) {
      if (kept.made === true && kept.computer === "waiting" && kept.agent && (await ready()))
        return addLater(kept.agent, kept.switched === true, provider.macService(signal));
      return;
    }
    if (!(await ready())) return;
    const empty = async () => {
      const { agents } = await call<{ agents: unknown[] }>("agents", "list");
      if (!(await ready())) return false;
      if (!agents.length) return true;
      mark({ ...kept, made: false });
      return false;
    };
    if (first && !(await empty())) return;
    const answers = provider.macService(signal);
    const timer = new AbortController();
    const answered = first
      ? await Promise.race([
          answers,
          delay(MAC_ANSWERS_MS, undefined, { signal: timer.signal }).catch(() => undefined),
        ]).finally(() => timer.abort())
      : await answers;
    if (!(await ready())) return;
    const by = newAnswer();
    if (!by) return true;
    // The bundled executor was checked above. Another provider can offer the same runtime.
    const { bases } = await call<z.infer<typeof creation.methods.catalog.output>>(
      "creation",
      "catalog",
    );
    const choice = bases.find(
      (base) =>
        base.provider === agents &&
        base.id === "assistant" &&
        base.choice.executor === options.executor,
    )?.choice;
    if (!choice || !(await ready()) || !(await empty())) return;
    const create = (stack: ReturnType<typeof stackOf>) =>
      call<{ agent: string }>("creation", "create", {
        choice,
        request: { stack, name: FIRST_ASSISTANT },
      });

    if (!answered) {
      // AgentOrg Mac hasn't answered, or this machine has none: it is made without a computer.
      const onMac = answered === undefined;
      const { agent } = await create(stackOf(rest("none")));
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
      if (await ready()) return addLater(agent, kept.switched === true, answers);
      return;
    }

    // A switch that fails ends the tries, as a creation that fails does.
    if (!kept.switched) {
      await switchOn();
      kept.switched = true;
      mark(kept);
      if (!(await ready())) return;
    }
    const without = await noScreen();
    if (!(await ready())) return;
    const stack = stackOf([computerUnit(!without), ...rest()]);
    // Why this computer can't be had now, if it can't: its unit's check says.
    const { problems } = await call<{ problems: { unit?: number; message: string }[] }>(
      "creation",
      "check",
      { choice, stack },
    );
    if (!(await ready())) return;
    const notHere = problems.find((one) => one.unit === 0)?.message;
    if (notHere) {
      refusedBy = by;
      say(`First run: the Assistant isn't made yet: ${notHere}`);
      return true;
    }
    // Switching, reading the form and checking the stack all gave the owner time to create.
    if (!(await empty())) return;
    const { agent } = await create(stack);
    mark({ switched: true, made: true, agent });
    if (without) log(`First run: the Assistant was made without the screen: ${without}`);
  }

  for (let wait = AGAIN_FIRST_MS, first = true; ; wait = Math.min(wait * 2, AGAIN_MOST_MS)) {
    const again = await attempt(first).catch((error: unknown) => {
      say(`First run: the Assistant couldn't be made: ${message(error)}`);
    });
    if (again !== true || signal.aborted) return;
    first = false;
    await delay(wait, undefined, { signal }).catch(() => undefined);
    if (signal.aborted) return;
  }
}
