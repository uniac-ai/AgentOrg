// The desktop's private control pipe. Keep reading Quit while a dashboard request is pending.
import { fstatSync } from "node:fs";
import { resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

export async function launch(input, start, event, signals = process) {
  const commands = createInterface({ input, crlfDelay: Infinity });
  const shutdown = new AbortController();
  let stopped = false;
  let app;
  let failure;
  const stop = () => {
    stopped = true;
    shutdown.abort();
    commands.close();
  };
  commands.once("close", stop);
  signals.once("SIGINT", stop);
  signals.once("SIGTERM", stop);

  async function open(request) {
    if (stopped) return;
    if (!app) {
      const { code, ...config } = request;
      const allowed = config.mode === "local" ? ["mode", "home"] : ["mode", "home", "coordinator"];
      if (
        !["local", "connect"].includes(config.mode) ||
        Object.keys(config).some((key) => !allowed.includes(key)) ||
        (code !== undefined && (typeof code !== "string" || config.mode !== "connect"))
      )
        throw new Error();
      app = await start(config, { code, shutdown });
      void app.closed.then(({ lost }) => {
        if (lost && !stopped) event({ event: "error", reason: "startup" });
        stop();
      });
    } else if (request.action !== "open" || Object.keys(request).length !== 1) {
      throw new Error();
    }
    if (shutdown.signal.aborted) return;
    // A successful start has already selected the device. Keep the origin on an open error.
    let opened = false;
    try {
      opened = await app.open();
    } catch {}
    if (shutdown.signal.aborted) return;
    if (opened) event({ event: "ready" });
    else {
      event({ event: "error", reason: "open" });
      stop();
    }
  }

  let work = Promise.resolve();
  try {
    for await (const line of commands) {
      if (stopped) break;
      if (line.length > 8192) throw new Error();
      const request = JSON.parse(line);
      if (request.action === "quit" && Object.keys(request).length === 1) break;
      work = work
        .then(() => open(request))
        .catch((error) => {
          if (!stopped) failure = error;
          stop();
        });
    }
  } finally {
    stop();
    signals.off("SIGINT", stop);
    signals.off("SIGTERM", stop);
    await work;
    await app?.close();
  }
  if (failure) throw failure;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { PairingError, startDistribution } = await import("@agentorg/cli/distribution");
  const event = (value) => {
    if (value.event === "error") process.exitCode = 1;
    process.stdout.write(`${JSON.stringify(value)}\n`);
  };
  try {
    const pipe = fstatSync(0);
    if (!pipe.isFIFO() && !pipe.isSocket()) throw new Error();
    await launch(process.stdin, startDistribution, event);
  } catch (error) {
    event({ event: "error", reason: error instanceof PairingError ? "pairing" : "startup" });
  }
}
