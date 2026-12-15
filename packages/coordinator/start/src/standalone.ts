// A coordinator can run on its own. The page is a folder supplied by the caller. Execution and
// computer providers join the Hub separately and need grants before management can use them.
import { chmodSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { frontendOf, type GatewayOptions, startGateway } from "@agentorg/gateway";
import { openHub } from "./hub.js";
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

async function startPrograms(
  person: Parameters<Startup>[0],
  given: Parameters<Startup>[1],
  startProvider?: StartProvider,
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
    const management = await startManagement(kit, {
      managerFor: placement.managerFor,
      providers: { mcp, agents: placement.id },
      templates: [],
      capabilityTemplates: [],
    });
    if (!management) throw new Error("Management did not start.");
    // Check the person's actual route to management before reporting readiness.
    await kit.call("agents", "list");
    return { management, mcp, placement, close };
  } catch (error) {
    await close();
    throw error;
  }
}

/** The coordinator can also serve a separate frontend through its Gateway. */
export async function startCoordinator(options: {
  home: string;
  frontend?: string;
  version: string;
  port?: number;
  publicOrigin?: string;
  enrollment?: boolean;
  startProvider?: StartProvider;
}) {
  const { home, frontend, version, port } = options;
  frontendOf(frontend, version);
  const hub = await openHub({ home });
  const app = await startGateway({
    ...hub,
    home,
    frontend,
    version,
    port,
    publicOrigin: options.publicOrigin,
    enrollment: options.enrollment,
    defaultPort: 0,
    startPrograms: (person, given) => startPrograms(person, given, options.startProvider),
  });
  if (!(await app.firstRun)) {
    await app.close();
    throw new Error("The coordinator could not start its programs.");
  }
  return app;
}
