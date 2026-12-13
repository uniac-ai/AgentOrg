// No bundled provider or local computer service. Only the owner knows the three homes.
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { startAgents } from "@agentorg/agent-provider";
import { startComputerProvider } from "@agentorg/computer-sdk/connector";
import { hubBinding, programKit, registerComputer, startCoordinator } from "@agentorg/coordinator";
import { newFolder, personOf, until } from "./programs-kit.ts";

test("a standalone coordinator restores a stopped agent, its Cordis mounts and separately granted computer", async () => {
  const home = newFolder("coordinator-");
  const frontend = newFolder("page-");
  const worker = newFolder("worker-");
  const machine = newFolder("computer-");
  writeFileSync(join(frontend, "index.html"), "Test page");
  let agent = "";
  let web = "";
  let toolActor = "";
  let previousStore: string | undefined;
  for (const restart of [false, true]) {
    const app = await startCoordinator({ home, frontend, version: "0.0.1", port: 0 });
    const owner = personOf(app, home);
    const given = { hubUrl: app.hubUrl, log: () => {} };
    const kit = programKit(owner, { ...given, root: worker });
    const connector = programKit(owner, { ...given, root: machine });
    let computer: Awaited<ReturnType<typeof startComputerProvider>> | undefined;
    try {
      const programs = await app.firstRun;
      assert(programs);
      const { placement } = programs;
      const { executor } = await startAgents(kit, {
        fetch: async () => {
          throw new Error("Unexpected model call");
        },
      });
      assert(executor);
      if (!restart) {
        await owner.call("placement", "register", { executor });
        ({ agent } = await owner.call<{ agent: string }>("agents2", "create", { name: "First" }));
        await owner.call("agents2", "mount", {
          agent,
          provider: placement.id,
          capability: "memory",
          arguments: {},
        });
        await assert.rejects(registerComputer(kit, executor), { code: "version_mismatch" });
      }
      const read = () =>
        owner.call<{
          status: { state: string };
          composition?: { name: string; state: string }[];
        }>("agents2", "get", { agent });
      await until(
        async () => (await read()).status.state === (restart ? "stopped" : "running"),
        "the assigned agent",
      );
      await until(
        async () =>
          (await read()).composition?.some((c) => c.name === "memory" && c.state === "mounted") ??
          false,
        "the memory plugin in the agent's Cordis context",
      );
      const saved = placement.data.agents().find((r) => r.agent === agent);
      assert(saved?.scope);
      assert.notEqual(saved.scope, previousStore);
      previousStore = saved.scope;
      assert.equal(saved.executor, executor);
      assert.equal(saved.stopped, restart);
      if (restart) await owner.call("agents2", "start", { agent });
      const identity = await connector.identity("computer", "Computers", [hubBinding("actors")]);
      const offered = async () =>
        (
          await owner.call<{ capabilities: { id: string; provider: string }[] }>(
            "agents2",
            "capabilities",
          )
        ).capabilities
          .filter((c) => c.provider === identity.actorId)
          .map((c) => c.id)
          .sort();
      computer = await startComputerProvider({
        ...identity,
        hubUrl: app.hubUrl,
        dir: connector.dirOf("connector"),
        agentsFolder: connector.dirOf("agents"),
        dataFolder: connector.dirOf("data"),
        webUrl: "http://127.0.0.1:9/mcp",
        macRecord: null,
        path: "",
        log: connector.programLog,
      });
      if (!restart) {
        assert.deepEqual(await offered(), []);
        // The second grant fails after the first was made. Roll back the first one.
        const interrupted = {
          call<T>(slot: string, method: string, input: unknown) {
            if (
              slot === "grants" &&
              method === "expose" &&
              (input as { export: string }).export === "capabilities"
            )
              return Promise.reject<T>(new Error("Interrupted"));
            return connector.call<T>(slot, method, input);
          },
        };
        await assert.rejects(registerComputer(interrupted, identity.actorId), /Interrupted/);
        assert(
          !app.hub.state.bindings(programs.management).some((b) => b.provider === identity.actorId),
        );
        await registerComputer(connector, identity.actorId);
        await registerComputer(connector, identity.actorId);
      }
      await until(async () => (await offered()).includes("computer"), "computer capabilities");
      assert.deepEqual(await offered(), ["computer", "web"]);
      const { units } = await owner.call<{ units: { id: string; provider: string }[] }>(
        "agents",
        "units",
      );
      assert.equal(
        units.filter((u) => u.provider === identity.actorId && u.id === "computer").length,
        1,
      );
      // An external tool belongs to the computer. Restoring the executor before
      // this provider rejoins must not require "web" to be a local Cordis plugin.
      if (!restart) {
        const result = await owner.call<{ mounted: string }>("agents2", "mount", {
          agent,
          provider: identity.actorId,
          capability: "web",
          arguments: { service: "exa" },
        });
        assert(result.mounted);
        web = result.mounted;
        const link = app.hub.state.binding(agent, "web");
        assert(link);
        toolActor = link.provider;
      }
      assert.equal(app.hub.state.binding(agent, "web")?.provider, toolActor);
      await until(() => app.hub.connected(toolActor), "the agent's web tool to join");
      if (restart) {
        await owner.call("agents2", "unmount", { agent, mounted: web });
        assert(!app.hub.state.binding(agent, "web"));
        assert.equal(app.hub.state.actor(toolActor).state, "closed");
      }
      await computer.close();
      computer = undefined;
      await until(async () => (await offered()).length === 0, "the computer to disconnect");
      assert.equal((await read()).status.state, "running");
      await owner.call("agents2", "stop", { agent });
      if (restart) {
        await owner.call("agents2", "remove", { agent });
        assert.deepEqual(placement.data.agents(), []);
      }
    } finally {
      await computer?.close();
      for (const stop of kit.closers) await stop();
      await owner.close();
      await app.close();
    }
  }
});
