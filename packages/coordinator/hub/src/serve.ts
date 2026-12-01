import { chmodSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Hub } from "./router.js";
import { listen } from "./server.js";

/**
 * Run a Hub in `home`, serving on loopback at `port` (0 for any free one), and leave its address
 * in `<home>/url` for the person's commands. It throws as `Hub.open` does when another Hub has the
 * home, or the home is from a newer version. `close` removes the address if it is still this
 * Hub's, so no command tries an address nothing serves, then stops serving and closes the Hub.
 */
export async function serve({
  home,
  port,
}: {
  home: string;
  port: number;
}): Promise<{ url: string; close(): Promise<void> }> {
  mkdirSync(home, { recursive: true, mode: 0o700 });
  const hub = Hub.open(home);
  let listener: Awaited<ReturnType<typeof listen>>;
  try {
    listener = await listen(hub, { port });
  } catch (error) {
    hub.close();
    throw error;
  }
  const file = join(home, "url");
  writeFileSync(`${file}.tmp`, `${listener.url}\n`, { mode: 0o600 });
  renameSync(`${file}.tmp`, file);
  chmodSync(file, 0o600);
  return {
    url: listener.url,
    async close() {
      try {
        if (readFileSync(file, "utf8").trim() === listener.url) rmSync(file);
      } catch {
        // Already gone.
      }
      await listener.close();
      hub.close();
    },
  };
}
