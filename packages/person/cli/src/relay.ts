import { spawn } from "node:child_process";
import WebSocket from "ws";
import { waited } from "./wait.js";

const write = (stream: NodeJS.WriteStream, text: string) => stream.write(`${text}\n`);

/**
 * Whether the app answers at its address. A record left by an app that crashed can name a process
 * that has since been given to something else, so a living pid isn't enough.
 */
export async function answers(url: string): Promise<boolean> {
  try {
    await fetch(url, { signal: AbortSignal.timeout(2_000) });
    return true;
  } catch {
    return false;
  }
}

/** Open an address in the person's browser; whether something took it. */
export function openBrowser(url: string): Promise<boolean> {
  const [program, args] =
    process.platform === "darwin"
      ? ["open", [url]]
      : process.platform === "win32"
        ? ["cmd", ["/c", "start", '""', url]]
        : ["xdg-open", [url]];
  return new Promise((done) => {
    const child = spawn(program as string, args as string[], { stdio: "ignore", detached: true });
    child.once("error", () => done(false));
    child.once("spawn", () => {
      child.unref();
      done(true);
    });
  });
}

/** A fresh sign-in address from the running app, through the CLI's token. */
async function signInAddress(app: { url: string; token: string }): Promise<string> {
  const response = await fetch(`${app.url}/api/code`, {
    method: "POST",
    headers: { Authorization: `Bearer ${app.token}` },
  });
  if (!response.ok)
    throw new Error(`AgentOrg at ${app.url} refused to sign a browser in (${response.status}).`);
  const { code } = (await response.json()) as { code: string };
  return `${app.url}/signin#${code}`;
}

/** What the gateway answers a call: its result, or the error it was refused with. */
type Reply = { result?: unknown; error?: { name: string; message: string; code?: string } };

/**
 * One call through the running app's gateway, as the person; its result printed as JSON. A
 * refusal that can still go through is waited through, for `bound` at most: the person's command
 * gives none, a test a shorter one. `unreachable` when nothing answers there, so the caller can go
 * another way.
 */
export function throughApp(
  app: { url: string; token: string },
  call: { slot: string; method: string; input: unknown },
  bound?: number,
): Promise<"done" | "unreachable"> {
  return new Promise((done) => {
    let answered = false;
    const socket = new WebSocket(`${app.url.replace(/^http/, "ws")}/api`, {
      headers: { Authorization: `Bearer ${app.token}` },
    });
    /** Each call sent and not answered yet, by its id: what its reply settles. */
    const asked = new Map<number, (reply: Reply) => void>();
    let sent = 0;
    const ask = (slot: string, method: string, input: unknown) =>
      new Promise<unknown>((resolve, reject) => {
        const id = ++sent;
        asked.set(id, (reply) => (reply.error ? reject(reply.error) : resolve(reply.result)));
        socket.send(JSON.stringify({ id, op: "call", slot, method, input }));
      });
    /** The call's last reply, printed. */
    const answer = (reply: Reply) => {
      answered = true;
      socket.close();
      if (reply.error) {
        write(
          process.stderr,
          reply.error.name === "Refused"
            ? `Refused (${reply.error.code}): ${reply.error.message}`
            : `${reply.error.name}: ${reply.error.message}`,
        );
        process.exitCode = 1;
      } else write(process.stdout, JSON.stringify(reply.result, null, 2));
      done("done");
    };
    socket.once("open", () => {
      void waited(ask, call, bound).then(
        (result) => answer({ result }),
        (error: Reply["error"]) => answer({ error }),
      );
    });
    socket.on("message", (data) => {
      const reply = JSON.parse(String(data)) as Reply & { id?: number };
      const settle = reply.id === undefined ? undefined : asked.get(reply.id);
      if (!settle) return;
      asked.delete(reply.id as number);
      settle(reply);
    });
    socket.once("error", (error: NodeJS.ErrnoException) => {
      if (error.code === "ECONNREFUSED") return done("unreachable");
      write(process.stderr, `The app didn't answer: ${error.message}`);
      process.exitCode = 1;
      done("done");
    });
    socket.once("close", () => {
      if (answered) return;
      write(process.stderr, "The app closed the connection before answering; check its state.");
      process.exitCode = 1;
      done("done");
    });
  });
}

/** Sign a browser in to the running app; whether one opened. */
export async function signBrowserIn(app: { url: string; token: string }): Promise<boolean> {
  return openBrowser(await signInAddress(app));
}

/**
 * `agentorg open`: sign a browser in to the app running on `home`, which `app` is as the home
 * records it, if it does. Where it can't, it says why and exits 1.
 */
export async function openApp(
  home: string,
  app: { url: string; token: string } | undefined,
): Promise<void> {
  if (!app || !(await answers(app.url))) {
    write(
      process.stderr,
      `AgentOrg isn't running in ${home}. Run ${process.platform === "darwin" ? "agentorg start" : "agentorg"} first.`,
    );
    process.exit(1);
  }
  let opened: boolean;
  try {
    opened = await signBrowserIn(app);
  } catch (error) {
    write(process.stderr, error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
  if (!opened) {
    write(process.stderr, "No browser could be opened here.");
    process.exit(1);
  }
}
