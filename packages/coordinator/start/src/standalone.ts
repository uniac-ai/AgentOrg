// A coordinator can run on its own. The page is a folder supplied by the caller. Execution and
// computer providers join the Hub separately and need grants before management can use them.
import { chmodSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { frontendOf, type GatewayOptions, startGateway } from "@agentorg/gateway";
import { openHub } from "./hub.js";
import { startPlacement } from "./placement.js";
import { programKit, startManagement, startMcp } from "./programs.js";

interface Programs {
  management: string;
  placement: Awaited<ReturnType<typeof startPlacement>>;
  mcp: string;
  close(): Promise<void>;
}

const startPrograms: GatewayOptions<Programs>["startPrograms"] = async (person, given) => {
  const root = join(given.home, "programs");
  mkdirSync(root, { recursive: true, mode: 0o700 });
  chmodSync(root, 0o700);
  const kit = programKit(person, { ...given, root });
  const close = async () => {
    for (const stop of kit.closers) await stop();
  };
  try {
    const mcp = await startMcp(kit);
    if (!mcp) throw new Error("MCP did not start.");
    const placement = await startPlacement(kit, given.hub);
    const management = await startManagement(kit, {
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
};

/** Start on loopback. A missing page or management service is a failed start, even on a new home. */
export async function startCoordinator(options: {
  home: string;
  frontend: string;
  version: string;
  port?: number;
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
    defaultPort: 0,
    startPrograms,
  });
  if (!(await app.firstRun)) {
    await app.close();
    throw new Error("The coordinator could not start its programs.");
  }
  return app;
}
