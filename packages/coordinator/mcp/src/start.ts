// The module's start, which puts its parts together: the provider's Actor, with its provider end
// and its hub end, and the connections it keeps, each with its own Actor, in its private file.
import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type Log, Refused } from "@agentorg/sdk";
import { connect } from "@agentorg/sdk/client";
import { z } from "zod";
import type { Timing } from "./connection.js";
import { Connection } from "./connections.js";
import { hubEnd, hubSlots } from "./hub.js";
import { namedSecrets, parseConnection, type Secrets, type Spec, targetOf } from "./kinds.js";
import { offer, providerExports } from "./provider.js";
import { notPublic } from "./public.js";

/** What is kept of a connection between runs, in the provider's private file. */
const Stored = z.object({
  credential: z.string(),
  kind: z.string(),
  params: z.record(z.string(), z.unknown()),
  secrets: z.record(z.string(), z.string()),
  /** The agent it was mounted on, as a capability: none for one made as a unit. */
  agent: z.string().optional(),
});
const FILE = "connections.json";

export interface McpProviderOptions {
  hubUrl: string;
  /** The provider's own Actor, bound to `hub.actors@1` at its slot `actors`. */
  actorId: string;
  credential: string;
  /** A private folder of the provider's, which holds each connection's Hub credential. */
  dir: string;
  log?: Log;
  /** How often a server is checked, and the first wait before trying one again. For tests. */
  timing?: Timing;
}

export interface McpProvider {
  /** Leave the Hub and let every server go. The connections stay, and resume at the next start. */
  close(): Promise<void>;
}

const quiet: Log = { info() {}, warn() {}, error() {} };

/**
 * Run the built-in MCP provider as an Actor exporting `unit.provider@1` as `provider`, and
 * `capability.provider@1` as `capabilities`. It offers two kinds, `url` and `command`, as units and
 * as capabilities an agent may hold any number of; a server it starts runs with this process's
 * rights. Connections made earlier are joined again at the start.
 */
export async function startMcpProvider(options: McpProviderOptions): Promise<McpProvider> {
  const log = options.log ?? quiet;
  const { hubUrl, dir } = options;
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  const path = join(dir, FILE);
  /** The file, entry by entry; one that can't be read is set aside and the rest still run. */
  const read = (): Record<string, z.infer<typeof Stored>> => {
    let raw: string;
    try {
      raw = readFileSync(path, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
      throw error;
    }
    const entries = z.record(z.string(), z.unknown()).safeParse(
      (() => {
        try {
          return JSON.parse(raw);
        } catch {
          return undefined;
        }
      })(),
    );
    if (!entries.success) {
      renameSync(path, `${path}.unreadable-${Date.now()}`);
      log.error("The connections file can't be read: it is set aside and starts empty.");
      return {};
    }
    const kept: Record<string, z.infer<typeof Stored>> = {};
    for (const [id, entry] of Object.entries(entries.data)) {
      const parsed = Stored.safeParse(entry);
      if (parsed.success) kept[id] = parsed.data;
      else log.error(`Connection ${id} can't be read, and is left out.`);
    }
    return kept;
  };
  const stored = read();
  const save = () => {
    writeFileSync(`${path}.tmp`, JSON.stringify(stored), { mode: 0o600, flush: true });
    renameSync(`${path}.tmp`, path);
  };

  const connections = new Map<string, Connection>();
  const open = async (actorId: string, credential: string, spec: Spec, secrets: Secrets) => {
    const connection = new Connection(spec, secrets, log, options.timing);
    await connection.join({ hubUrl, actorId, credential });
    connections.set(actorId, connection);
    return connection;
  };
  let closing = false;
  const endAll = () => Promise.all([...connections.values()].map((c) => c.end()));
  const held = (id: string) => {
    const connection = connections.get(id);
    if (!connection) throw new Refused("unknown", `This provider holds no connection ${id}.`);
    return connection;
  };

  for (const [actorId, { credential, kind, params, secrets }] of Object.entries(stored)) {
    const { spec, secrets: hidden, why } = parseConnection(kind, params, secrets);
    if (!spec) {
      log.error(`Connection ${actorId} can't be read: ${why}`);
      continue;
    }
    try {
      (await open(actorId, credential, spec, hidden)).run();
    } catch (error) {
      log.error(`Connection ${actorId} didn't rejoin the Hub: ${String(error)}`);
      // The Hub no longer knows it: its Actor was closed while the provider was away.
      if (error instanceof Refused && error.code === "forbidden") {
        delete stored[actorId];
        save();
      }
    }
  }

  const provider = await connect({
    hubUrl,
    actorId: options.actorId,
    credential: options.credential,
    slots: hubSlots,
    exports: providerExports,
    log,
    start(ctx) {
      const hub = hubEnd(ctx.slots.actors);

      /**
       * Make a connection to a server of `kind`, kept privately with its secrets: as a unit, or as a
       * capability on `agent`. What doesn't fit its kind is said, and nothing is made.
       */
      const make = async (
        kind: string,
        params: Record<string, unknown>,
        secrets: Secrets,
        name: string,
        agent?: string,
      ): Promise<{ connection: string; target: string } | { why: string }> => {
        const named = namedSecrets(secrets);
        if (!named.secrets) return { why: named.why ?? "Its secrets don't fit." };
        const { spec, secrets: hidden, why } = parseConnection(kind, params, named.secrets);
        if (!spec) return { why };
        // Said now, as well as at each request.
        const away = spec.kind === "url" && spec.public ? await notPublic(spec.url) : undefined;
        if (away) return { why: away };
        const { actorId, credential } = await hub.create(name);
        let connection: Connection | undefined;
        try {
          connection = await open(actorId, credential, spec, hidden);
          if (closing) throw new Refused("unavailable", "This provider is stopping.");
          stored[actorId] = {
            credential,
            kind,
            params,
            secrets: hidden,
            ...(agent ? { agent } : {}),
          };
          save();
          connection.run();
        } catch (error) {
          connections.delete(actorId);
          delete stored[actorId];
          await connection?.end();
          await hub.close(actorId).catch(() => {});
          throw error;
        }
        return { connection: actorId, target: targetOf(spec) };
      };
      /** Close a connection's Actor and let its server go; its kept secrets go with it. */
      const takeOff = async (connection: string): Promise<Record<string, never>> => {
        const found = held(connection);
        await hub.close(connection);
        connections.delete(connection);
        delete stored[connection];
        try {
          save();
        } finally {
          await found.end();
        }
        return {};
      };

      offer(ctx.exports, {
        make,
        held,
        agentOf: (id) => stored[id]?.agent,
        takeOff,
        nameOf: hub.nameOf,
      });
    },
  }).catch(async (error) => {
    await endAll();
    throw error;
  });

  return {
    async close() {
      closing = true;
      await endAll();
      provider.close();
    },
  };
}
