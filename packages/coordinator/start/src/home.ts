import fs from "node:fs";
import { dirname, join } from "node:path";

/** Even a damaged executor registry must be preserved. Earlier homes without one can start. */
export function homeRefusal(home: string): string | undefined {
  const registry = join(home, "programs", "agents", "agents.json");
  try {
    if (!fs.lstatSync(registry, { throwIfNoEntry: false })) {
      // ENOENT can also mean a dangling link higher up. Follow the nearest existing entry.
      let parent = dirname(registry);
      while (parent !== dirname(parent) && !fs.lstatSync(parent, { throwIfNoEntry: false }))
        parent = dirname(parent);
      if (fs.statSync(parent).isDirectory()) return;
    }
  } catch {
    // An inaccessible path cannot establish that the registry is absent.
  }
  return "This home contains executor-owned agents. Preserve it and start the coordinator in a new home.";
}
