import fs from "node:fs";
import { dirname, join } from "node:path";

function missing(path: string) {
  try {
    fs.lstatSync(path);
    return false;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return true;
  }
}

/** Even a damaged executor registry must be preserved. Earlier homes without one can start. */
export function homeRefusal(home: string): string | undefined {
  const registry = join(home, "programs", "agents", "agents.json");
  try {
    if (missing(registry)) {
      // ENOENT can also mean a dangling link higher up. Follow the nearest existing entry.
      let parent = dirname(registry);
      while (parent !== dirname(parent) && missing(parent)) parent = dirname(parent);
      if (fs.statSync(parent).isDirectory()) return;
    }
  } catch {
    // An inaccessible path cannot establish that the registry is absent.
  }
  return "This home contains executor-owned agents. Preserve it and start the coordinator in a new home.";
}
