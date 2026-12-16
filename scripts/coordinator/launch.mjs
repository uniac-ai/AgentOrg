// One embedded dashboard per host child. Keep reading Quit during startup and handoff.
import { fstatSync } from "node:fs";
import { resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

async function dashboard(app, mode) {
  if (typeof app.url !== "string") throw new Error();
  const port = /^http:\/\/127\.0\.0\.1:([1-9]\d{3,4})$/.exec(app.url)?.[1];
  if (!port || Number(port) < 1024 || Number(port) > 65535 || port === "7731") throw new Error();
  const { ticket, label } = await app.embeddedTicket();
  if (typeof ticket !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(ticket)) throw new Error();
  if (label === undefined) return { event: "ready", port, ticket };
  if (mode !== "connect" || typeof label !== "string" || !/^Mac · [0-9A-F]{6,32}$/.test(label))
    throw new Error();
  return { event: "ready", port, ticket, label };
}

// Swift sends the first status only after the current document is authenticated.
// Document loss may supersede a pending On with Off. No late reply can undo that.
function folderChannel(folders, signal, send, fail) {
  let number = 0;
  let pending;
  let state;
  const reply = (request, next) => {
    if (signal.aborted) return;
    pending = undefined;
    state = next;
    send({ event: "folders", request, state });
  };
  void folders?.lost.then(() => {
    if (state === "unavailable" || signal.aborted) return;
    if (number) reply("0", "unavailable");
    else state = "unavailable";
  }, fail);
  return (message) => {
    const { action, request, value } = message;
    if (
      action !== "folders" ||
      Object.keys(message).length !== 3 ||
      number >= 999_999_999 ||
      request !== String(number + 1) ||
      !["status", "on", "off"].includes(value) ||
      (number === 0 && value !== "status") ||
      (pending && !(pending.value === "on" && value === "off")) ||
      (value === "on" && state === "on")
    )
      throw new Error();
    number++;
    if (!folders || state === "unavailable") return reply(request, "unavailable");
    if (state === "unpaired") return reply(request, "unpaired");
    pending = message;
    void folders.request(value).then((next) => {
      if (pending !== message || signal.aborted) return;
      if (
        !["unavailable", "unpaired", "off", "on"].includes(next) ||
        (next === "on" && value !== "on")
      )
        return fail();
      reply(request, next);
    }, fail);
  };
}

export async function launch(input, start, event, signals = process) {
  const commands = createInterface({ input, crlfDelay: Infinity });
  const shutdown = new AbortController();
  let stopped = false;
  let app;
  let folders;
  let failure;
  const stop = () => {
    stopped = true;
    shutdown.abort();
    commands.close();
  };
  commands.once("close", stop);
  signals.once("SIGINT", stop);
  signals.once("SIGTERM", stop);

  function failed(error = new Error()) {
    if (!stopped) failure = error;
    stop();
  }

  async function open(request) {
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
    if (shutdown.signal.aborted) return;
    // A successful start has already selected the device. Keep the origin on an open error.
    try {
      const ready = await dashboard(app, config.mode);
      if (shutdown.signal.aborted) return;
      folders = folderChannel(app.folders, shutdown.signal, event, failed);
      event(ready);
    } catch {
      if (!shutdown.signal.aborted) event({ event: "error", reason: "open" });
      stop();
    }
  }

  let work;
  try {
    for await (const line of commands) {
      if (stopped) break;
      if (line.length > 8192) throw new Error();
      const request = JSON.parse(line);
      if (request.action === "quit" && Object.keys(request).length === 1) break;
      if (!work) work = open(request).catch(failed);
      // Each folder field is a constrained string without commas. Reject duplicate JSON keys.
      else if (folders && line.split(",").length === 3) folders(request);
      else throw new Error();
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
  const privatePipe = (fd) => {
    const pipe = fstatSync(fd);
    return pipe.isFIFO() || pipe.isSocket();
  };
  if (!privatePipe(0) || !privatePipe(1)) process.exit(1);
  process.stdout.on("error", () => process.stdin.destroy());
  const { PairingError, startDistribution } = await import("@agentorg/cli/distribution");
  const event = (value) => {
    if (value.event === "error") process.exitCode = 1;
    process.stdout.write(`${JSON.stringify(value)}\n`);
  };
  try {
    const { startDesktopComputer } = await import("./dist/src/desktop-computer.js");
    const { folderControl } = await import("./dist/src/folder-control.js");
    const start = (config, options) =>
      startDistribution(config, { ...options, native: { startDesktopComputer, folderControl } });
    await launch(process.stdin, start, event);
  } catch (error) {
    event({ event: "error", reason: error instanceof PairingError ? "pairing" : "startup" });
  }
}
