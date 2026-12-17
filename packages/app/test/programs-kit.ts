// What the programs' tests share: a home the app is started on in this process, the person
// reaching management and each agent's chat through `/api`, as `agentorg call` does, and a
// computer's service, started as the person would start it.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type test from "node:test";
import { after } from "node:test";
import WebSocket from "ws";
import { type App, type ProgramsOptions, startApp } from "../src/index.ts";

type Reply = {
  id?: number;
  sub?: number;
  result?: unknown;
  error?: { code?: string };
  payload?: unknown;
};

export function personOf(app: Pick<App, "url">, home: string) {
  const socket = new WebSocket(`${app.url.replace("http", "ws")}/api`, {
    headers: { Authorization: `Bearer ${readFileSync(join(home, "cli-token"), "utf8").trim()}` },
  });
  const opened = new Promise((done) => socket.once("open", done));
  let id = 0;
  const waiting = new Map<number, (reply: Reply) => void>();
  const heard: Reply[] = [];
  const hearing = new Set<(reply: Reply) => void>();
  socket.on("message", (data) => {
    const reply = JSON.parse(String(data)) as Reply;
    if (reply.sub !== undefined) {
      heard.push(reply);
      for (const one of hearing) one(reply);
    } else if (reply.id !== undefined) waiting.get(reply.id)?.(reply);
  });
  return {
    heard,
    /** Be told of each event as it is heard. */
    hear(listener: (reply: Reply) => void) {
      hearing.add(listener);
    },
    close: async () => {
      await opened;
      socket.close();
    },
    async subscribe(slot: string, event: string) {
      await opened;
      socket.send(JSON.stringify({ sub: ++id, op: "subscribe", slot, event }));
      return id;
    },
    async call<T = Record<string, never>>(
      slot: string,
      method: string,
      input: unknown = {},
    ): Promise<T> {
      await opened;
      const reply = await new Promise<Reply>((done) => {
        waiting.set(++id, done);
        socket.send(JSON.stringify({ id, op: "call", slot, method, input }));
      });
      if (reply.error)
        throw Object.assign(new Error(JSON.stringify(reply.error)), { code: reply.error.code });
      return reply.result as T;
    },
  };
}
export type Person = ReturnType<typeof personOf>;

export async function until(condition: () => boolean | Promise<boolean>, what: string) {
  for (let i = 0; i < 2000; i++) {
    if (await condition()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.fail(`timed out waiting for ${what}`);
}

/** The browser Playwright installed for the tests. */
function headlessShell(): string {
  const root =
    process.env.PLAYWRIGHT_BROWSERS_PATH ??
    (process.platform === "darwin"
      ? join(homedir(), "Library", "Caches", "ms-playwright")
      : join(homedir(), ".cache", "ms-playwright"));
  // With no browsers installed at all, there is no such folder to read.
  const installed = existsSync(root) ? readdirSync(root) : [];
  for (const entry of installed.filter((one) => one.startsWith("chromium_headless_shell")))
    for (const inner of readdirSync(join(root, entry), { withFileTypes: true }))
      if (inner.isDirectory())
        for (const file of ["chrome-headless-shell", "headless_shell"])
          if (existsSync(join(root, entry, inner.name, file)))
            return join(root, entry, inner.name, file);
  throw new Error(
    `No headless shell under ${root}: run npx playwright install --only-shell chromium`,
  );
}
/**
 * A real service on `data`, as the person would start it, stopped when the test ends. It drives the
 * headless shell: left to itself, the service starts the Chrome installed on the machine.
 */
export async function startService(t: test.TestContext, data: string, more: string[] = []) {
  const service = spawn(
    process.execPath,
    [
      join(
        dirname(createRequire(import.meta.url).resolve("@agentorg/computer")),
        "agentcomputer.js",
      ),
      "serve",
      "--listen",
      "127.0.0.1:0",
      "--data",
      data,
      "--browser-path",
      headlessShell(),
      ...more,
    ],
    { stdio: "ignore" },
  );
  t.after(async () => {
    if (service.exitCode === null) {
      service.kill("SIGTERM");
      await once(service, "exit");
    }
  });
  await until(() => existsSync(join(data, "server.json")), "the service to start");
  return {
    apiUrl: JSON.parse(readFileSync(join(data, "server.json"), "utf8")).url as string,
    apiKey: readFileSync(join(data, "control-token"), "utf8").trim(),
  };
}
export type Binding = { consumer: string; slot: string; provider: string; export: string };

/** The slot the agent's chat was exposed to the person under, found as the pages find it. */
export const chatSlot = async (person: Person, agent: string) => {
  const { bindings } = await person.call<{ bindings: Binding[] }>("bindings", "list", {
    actor: "person",
  });
  return bindings.find((b) => b.provider === agent && b.export === "chat")?.slot as string;
};

const folders: string[] = [];
after(() => {
  for (const one of folders) rmSync(one, { recursive: true, force: true });
});
/**
 * A new folder, removed after the file's last test. A test's after hooks run in the order added,
 * so one added here would run before the hook that stops the app writing in it.
 */
export const newFolder = (prefix: string) => {
  const one = mkdtempSync(join(tmpdir(), prefix));
  folders.push(one);
  return one;
};

export async function open(
  t: test.TestContext,
  computer?: {
    dataFolder: string;
    webUrl: string;
    agentsFolder: string;
    macRecord?: string | null;
  },
  fetch?: (request: Request) => Promise<Response>,
  firstRun: {
    assistant?: boolean;
    log?: (line: string) => void;
    carried?: ProgramsOptions["carried"];
  } = {},
) {
  const home = newFolder("agentorg-programs-");
  const started: { app: App; person: Person }[] = [];
  /** Start the app, giving the first Assistant as `open` was asked unless `assistant` says. */
  const start = async (assistant = firstRun.assistant ?? false) => {
    const app = await startApp({
      home,
      defaultPort: 0,
      firstRun: {
        log: firstRun.log ?? (() => {}),
        // An empty path: the test starts any service itself.
        computer: { path: "", ...computer },
        ...(fetch ? { fetch } : {}),
        // Made only where a test asks for it, so no other test's agents change.
        assistant,
        ...(firstRun.carried ? { carried: firstRun.carried } : {}),
      },
    });
    const person = personOf(app, home);
    started.push({ app, person });
    return { app, person, ran: await app.firstRun };
  };
  const stop = async () => {
    const last = started.pop();
    await last?.person.close();
    await last?.app.close();
  };
  t.after(async () => {
    while (started.length) await stop();
  });
  return { home, start, stop };
}

export const createAssistant = async (person: Person, name: string, purpose?: string) => {
  const { creatables } = await person.call<{ creatables: { provider: string; id: string }[] }>(
    "agents",
    "creatable",
  );
  const [assistant] = creatables;
  assert.equal(assistant?.id, "assistant");
  return (
    await person.call<{ agent: string }>("agents", "create", {
      stack: { base: { provider: assistant.provider, creatable: assistant.id }, units: [] },
      name,
      ...(purpose ? { purpose } : {}),
    })
  ).agent;
};

/** The person's slot to an agent's conversation, once it answers. */
export async function chatOf(person: Person, agent: string) {
  const slot = await chatSlot(person, agent);
  await until(
    () =>
      person.call(slot, "list").then(
        () => true,
        () => false,
      ),
    "the chat to be exposed",
  );
  return slot;
}
