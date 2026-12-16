// A coordinator can run on its own. The page is a folder supplied by the caller. Execution and
// computer providers join the Hub separately and need grants before management can use them.
import { chmodSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import {
  frontendOf,
  type GatewayOptions,
  startGateway,
  validateEnrollment,
} from "@agentorg/gateway";
import { type ComputerScope, computerScope } from "./computer-scope.js";
import { openCheckedHub } from "./hub.js";
import { type LocalComputer, localComputer } from "./local-computer.js";
import { startPlacement } from "./placement.js";
import { type ProgramKit, programKit, startManagement, startMcp } from "./programs.js";

interface Programs {
  management: string;
  placement: Awaited<ReturnType<typeof startPlacement>>;
  mcp: string;
  close(): Promise<void>;
}

type StartProvider = (kit: ProgramKit, placement: Programs["placement"]) => Promise<void>;
type Startup = GatewayOptions<Programs>["startPrograms"];
interface DesktopOptions {
  /** Set only by a host assembled with the verified private folder boundary. */
  workFolders?: true;
  /** Running Local host only. Registration and lending stay off at startup. */
  provideLocalComputer?(control: LocalComputer): void;
}

async function startPrograms(
  person: Parameters<Startup>[0],
  given: Parameters<Startup>[1],
  startProvider?: StartProvider,
  desktop?: DesktopOptions,
) {
  const root = join(given.home, "programs");
  mkdirSync(root, { recursive: true, mode: 0o700 });
  chmodSync(root, 0o700);
  const kit = programKit(person, { ...given, root });
  const close = async () => {
    for (const stop of kit.closers) {
      try {
        await stop();
      } catch {
        // Keep the original error and let every remaining program finish.
      }
    }
  };
  try {
    const mcp = await startMcp(kit);
    if (!mcp) throw new Error("MCP did not start.");
    const placement = await startPlacement(kit, given.hub, { managed: true });
    given.providePlacement?.(placement);
    await startProvider?.(kit, placement);
    let computers: ComputerScope | undefined;
    const management = await startManagement(kit, {
      managerFor: placement.managerFor,
      computers(actor) {
        const scope = computerScope(given.hub, actor, placement.assignment, kit.catalogChanged);
        computers = scope;
        kit.closers.unshift(async () => scope.close());
        return scope.authority;
      },
      providers: { mcp, agents: placement.id },
      templates: [],
      capabilityTemplates: [],
    });
    if (!management || !computers) throw new Error("Management did not start.");
    // Check the person's actual route to management before reporting readiness.
    await kit.call("agents", "list");
    if (desktop?.workFolders) {
      given.provideComputer?.(computers.registration);
      desktop.provideLocalComputer?.(localComputer(given.hub, kit, computers));
    }
    return { management, mcp, placement, close };
  } catch (error) {
    await close();
    throw error;
  }
}

/** The coordinator can also serve a separate frontend through its Gateway. */
export async function startCoordinator(
  options: DesktopOptions & {
    home: string;
    frontend?: string;
    version: string;
    port?: number;
    publicOrigin?: string;
    enrollment?: boolean;
    /** Desktop Local uses a fresh in-memory owner session, even on an existing home. */
    embeddedOnly?: boolean;
    startProvider?: StartProvider;
  },
) {
  const { home, frontend, version, port } = options;
  frontendOf(frontend, version);
  const hub = await openCheckedHub(home, (path) => {
    if (!options.enrollment) return;
    try {
      validateEnrollment(path, options.embeddedOnly === true);
    } catch {
      throw new Error("The coordinator could not open its device records.");
    }
  });
  const app = await startGateway({
    ...hub,
    home,
    frontend,
    version,
    port,
    embeddedOnly: options.embeddedOnly,
    publicOrigin: options.publicOrigin,
    enrollment: options.enrollment,
    defaultPort: 0,
    startPrograms: (person, given) =>
      startPrograms(
        person,
        given,
        options.startProvider,
        options.embeddedOnly
          ? options.provideLocalComputer
            ? options
            : undefined
          : { workFolders: options.workFolders },
      ),
  });
  if (!(await app.firstRun)) {
    await app.close();
    throw new Error("The coordinator could not start its programs.");
  }
  return app;
}
