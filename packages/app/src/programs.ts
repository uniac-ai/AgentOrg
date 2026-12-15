// The app's programs: ChatGPT, the agent provider, the MCP provider, the computer connector and management, each an Actor
// of its own that this process runs on its own channel, with its own private folder under the home.
// Every step reads what is there before it acts, so each start converges on the same system.
import { chmodSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { startAgents } from "@agentorg/agent-provider";
import { startComputerProvider } from "@agentorg/computer-sdk/connector";
import {
  computerReady,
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
import { FIRST_CONTROL, runFirstAssistant } from "./first-assistant.js";

export { FIRST_CONTROL };

export interface ProgramsOptions {
  hub: import("@agentorg/hub").Hub;
  home: string;
  hubUrl: string;
  catalogChanged?: () => void;
  provideManagement?: (management: string) => void;
  providePlacement?: (placement: Awaited<ReturnType<typeof startPlacement>>) => void;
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
  const kit = programKit(person, { ...options, hubUrl, root, log });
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

  // Only bootstrap a new bundled provider. A saved identity with no grants can mean the
  // owner withdrew access, even when the first registration might have been interrupted.
  const { chatgpt, executor } = await startAgents(kit, {
    fetch: options.fetch,
    carried: options.carried,
  });

  const control = await startPlacement(kit, options.hub, { managed: true });
  options.providePlacement?.(control);
  const agents = control.id;
  // Placement restores returning executors only while both grants remain.
  if (executor && kit.firstIdentity(executor)) await control.register(executor);
  const mcp = await startMcp(kit);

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
    managerFor: control.managerFor,
    providers: { agents, mcp },
    registerComputer:
      computer && kit.firstIdentity(computer)
        ? (to) => registerComputer(options.hub, computer, to)
        : undefined,
    templates: [ASSISTANT_TEMPLATE],
    capabilityTemplates: [ASSISTANT],
    listWaitMs: options.listWaitMs,
  });

  if (options.assistant && executor && computer && management && computerProvider) {
    const stop = new AbortController();
    const assisting = runFirstAssistant({
      agents,
      executor,
      computer,
      management,
      provider: computerProvider,
      macRecord: options.computer?.macRecord,
      dirOf,
      call,
      log: programLog.error,
      signal: stop.signal,
      executorReady: () => control.ready(executor),
      computerReady: () => computerReady(options.hub, computer, management),
    }).finally(() => stop.abort());
    // Stop waiting and finish any creation before its providers stop.
    closers.unshift(async () => {
      stop.abort();
      await assisting;
    });
  }

  return {
    ...(chatgpt ? { chatgpt } : {}),
    placement: agents,
    ...(executor ? { executor } : {}),
    ...(mcp ? { mcp } : {}),
    ...(computer ? { computer } : {}),
    ...(management ? { management } : {}),
  };
}
