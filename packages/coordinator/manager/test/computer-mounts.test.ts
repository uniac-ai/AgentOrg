// Use only inert provider calls. No device or transport.
import assert from "node:assert/strict";
import test from "node:test";
import { PERSON } from "@agentorg/interfaces";
import { createHubEnd } from "../src/hub.ts";
import { createMounts } from "../src/mounts.ts";

function fixture() {
  const record = { mounted: [], capabilities: [], units: [] };
  const calls: string[] = [];
  const hub = createHubEnd({
    records: { agents: { agent: record } },
    computers: {
      root: (id: string) => (id === "computer" ? id : undefined),
      ready: () => true,
      setup() {},
      assigned: (id: string) => id === "agent",
      observe: () => () => {},
    },
  } as never);
  const provider = {
    actor: "computer",
    call: {
      capabilities: async () => ({ capabilities: [{ id: "computer", arguments: {} }] }),
      async mount() {
        calls.push("mount");
        return {
          mounted: "item",
          made: { connections: [{ slot: "files", connection: "other", target: "other" }] },
        };
      },
      async apply() {
        calls.push("apply");
        return { instance: "item", connections: [], results: [] };
      },
    },
  };
  const end = createMounts({
    hub,
    exposed: () => [provider],
    recordOf: () => record,
    save() {},
    changed: async () => {},
    give: async () => {},
    serial: (_agent: string, run: () => unknown) => run(),
    async wire() {
      calls.push("wire");
      return { connections: [], skills: [] };
    },
  } as never);
  return { end, calls, record };
}

test("a scoped mount cannot wire a foreign actor or keep its provisional record", async () => {
  const { end, calls, record } = fixture();
  const input = { provider: "computer", agent: "agent", capability: "computer", arguments: {} };
  await assert.rejects(end.mount(input, PERSON), { code: "forbidden" });
  assert.deepEqual(calls, []);
  assert.deepEqual(record.mounted, []);
});

test("a scoped computer cannot make a connection without a managed target", async () => {
  const { end, calls } = fixture();
  const [maker] = end.unitProviders();
  assert(maker);
  await assert.rejects(
    async () =>
      end.makeConnection(maker, {
        agent: PERSON,
        name: "Files",
        unit: "computer",
        values: {},
        secrets: {},
        needs: {},
      }),
    { code: "forbidden" },
  );
  assert.deepEqual(calls, []);
});
