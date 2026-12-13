import { existsSync } from "node:fs";
import { join } from "node:path";

/** Even a damaged executor registry must be preserved. Earlier homes without one can start. */
export function homeRefusal(home: string): string | undefined {
  if (existsSync(join(home, "programs", "agents", "agents.json")))
    return "This home contains executor-owned agents. Preserve it and start the coordinator in a new home.";
}
