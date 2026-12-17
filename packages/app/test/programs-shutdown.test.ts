// A refused registration must release the programs that started before it, just as shutdown does.
import assert from "node:assert/strict";
import { basename } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { openHub } from "@agentorg/coordinator";
import { startGateway } from "@agentorg/gateway";
import { PERSON } from "@agentorg/hub";
import { Refused } from "@agentorg/sdk";
import { startPrograms } from "../src/programs.ts";
import { newFolder, until } from "./programs-kit.ts";

for (const { name, withdraw, failClose } of [
  { name: "normal", withdraw: false, failClose: false },
  { name: "registration refused", withdraw: true, failClose: false },
  { name: "registration refused and closer failed", withdraw: true, failClose: true },
]) {
  test(`combined programs release their database and channels (${name})`, async (t) => {
    const home = newFolder("agentorg-shutdown-");
    const opened = await openHub({ home });
    const { hub } = opened;
    const allowed = new Set(["ChatGPT", "Executor", "AgentOrg", "Management"]);
    const channels = new Map<string, string>();
    const exec = t.mock.method(DatabaseSync.prototype, "exec");
    let placement: DatabaseSync | undefined;
    const off = hub.onConnected((actor) => {
      const program = hub.state.actor(actor).name;
      if (!allowed.has(program)) return;
      channels.set(program, actor);
      if (program !== "AgentOrg") return;
      exec.mock.restore();
      // Observe the actual open database before registration, without relying on OS descriptors.
      const db = exec.mock.calls
        .map((call) => call.this)
        .find(
          (db) =>
            db instanceof DatabaseSync &&
            db.isOpen &&
            basename(String(db.prepare("PRAGMA database_list").get()?.file)) === "agent-state.db",
        );
      assert(db instanceof DatabaseSync);
      placement = db;
      if (failClose) {
        t.mock.method(db, "close", () => {
          DatabaseSync.prototype.close.call(db);
          throw new Error("Failure after closing placement");
        });
      }
      const executor = channels.get("Executor");
      assert(executor && channels.has("ChatGPT"));
      assert.equal(hub.state.binding(executor, "model")?.provider, channels.get("ChatGPT"));
      if (withdraw) hub.state.unbind(PERSON, executor, "model");
    });
    let refused: unknown;
    const fetch = t.mock.fn(async () => assert.fail("Model access disabled"));
    const log = t.mock.fn((_message: string) => {});
    const app = await startGateway({
      ...opened,
      home,
      defaultPort: 0,
      version: "0.0.0-test",
      startPrograms: (person, given) =>
        startPrograms(
          {
            async call(slot, method, input) {
              if (
                slot === "actors" &&
                method === "create" &&
                !allowed.has((input as { name: string }).name)
              )
                throw new Error("Optional provider disabled");
              return person.call(slot, method, input);
            },
          },
          { ...given, assistant: false, log, fetch },
        ).catch((error: unknown) => {
          refused = error;
          throw error;
        }),
    });
    t.after(() => app.close());
    const started = await app.firstRun;
    off();
    assert(placement);
    assert(hub.connected(PERSON));
    if (withdraw) {
      assert.equal(started, undefined);
      assert(refused instanceof Refused);
      assert.equal(refused.code, "unavailable");
      assert.equal(refused.message, "The executor needs a compatible model binding.");
      assert(!placement.isOpen, "placement database left open on startup failure");
      assert.equal(
        log.mock.calls.some((c) => c.arguments[0].includes("Failure after closing placement")),
        failClose,
      );
      await until(
        () => [...channels.values()].every((id) => !hub.connected(id)),
        "programs to stop",
      );
    } else {
      assert(started?.management && started.executor && !started.computer && !started.mcp);
      assert([...channels.values()].every((id) => hub.connected(id)));
      assert(placement.isOpen);
    }
    await app.close();
    assert(!placement.isOpen);
    assert.equal(fetch.mock.callCount(), 0);
  });
}
