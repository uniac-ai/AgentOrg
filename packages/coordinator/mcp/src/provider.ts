// The provider end: the connections a person makes as units, and an agent holds as capabilities,
// through `unit.provider@1` and `capability.provider@1`.
import { capabilityProvider, type Unit, unitProvider } from "@agentorg/interfaces";
import { type Export, Refused } from "@agentorg/sdk";
import type { z } from "zod";
import type { ServerConnection } from "./connection.js";
import { LINES, parseConnection, type Secrets } from "./kinds.js";

const NAME = {
  id: "slot",
  type: "text",
  value: "string",
  title: "Name",
  description: "What the agent knows this connection as.",
  required: true,
} as const;
const GIVES = { slots: [{ field: "slot" }], skills: [], results: [] };

/** Each kind as a unit: it gives one connection, under the name it is filled in with. */
const UNITS = [
  {
    id: "url",
    title: "A server at an address",
    description: "Connects to an MCP server over HTTP.",
    form: [
      {
        id: "url",
        authority: "contacts",
        type: "text",
        value: "string",
        title: "Address",
        description: "It is shown and kept as written: a token goes in Token.",
        required: true,
      },
      { id: "token", type: "secret", value: "secret", title: "Token" },
      {
        id: "public",
        type: "toggle",
        value: "boolean",
        title: "Public addresses only",
        description:
          "It reaches only https servers on the public internet, never this machine or its network, and follows no redirect.",
      },
      NAME,
    ],
    needs: [],
    gives: GIVES,
  },
  {
    id: "command",
    title: "A local server this machine starts",
    description: "Starts an MCP server with this app's rights.",
    form: [
      {
        id: "command",
        authority: "runs",
        type: "text",
        value: "string",
        title: "Command",
        required: true,
      },
      { id: "args", authority: "runs", type: "lines", value: "strings", title: "Arguments" },
      { id: "cwd", authority: "runs", type: "directory", value: "string", title: "Working folder" },
      {
        id: LINES,
        type: "environment",
        value: "secret",
        title: "Secrets",
        description: "One NAME=value per line: each is an environment variable of the server.",
      },
      NAME,
    ],
    needs: [],
    gives: GIVES,
  },
] satisfies z.input<typeof Unit>[];

/** A command's secret lines, as a capability's argument: the environment, one NAME=value a line. */
const ENVIRONMENT = "environment";

/**
 * Each kind as a capability, by its unit's id: its form as the JSON Schema of its arguments, the
 * token and the environment marked secret, and the name the agent knows it by. An agent may hold
 * any number, one for each server. Its description is fixed.
 */
const CAPABILITIES = UNITS.map((unit) => {
  const properties: Record<string, z.core.util.JSONType> = {};
  const required: string[] = [];
  for (const field of unit.form) {
    const id = field.id === LINES ? ENVIRONMENT : field.id;
    const description = "description" in field ? field.description : undefined;
    properties[id] = {
      type: field.value === "boolean" ? "boolean" : field.value === "strings" ? "array" : "string",
      title: field.title,
      ...(description ? { description } : {}),
      ...(field.value === "strings" ? { items: { type: "string" } } : {}),
      ...(field.value === "secret" ? { secret: true } : {}),
    } as z.core.util.JSONType;
    if ("required" in field && field.required) required.push(id);
  }
  return {
    id: unit.id,
    title: unit.title,
    description: unit.description,
    arguments: { type: "object" as const, properties, required, additionalProperties: false },
    many: true as const,
  };
});

/**
 * A capability's arguments as its unit's values and secrets: the name the agent knows it by, its
 * connection's parameters, and its secrets by name. Unknown arguments are left for the kind's own
 * check to refuse.
 */
function fromArguments(kind: string, given: Record<string, unknown>) {
  const { slot, token, [ENVIRONMENT]: environment, ...params } = given;
  const secrets: Secrets = {};
  if (typeof token === "string" && token) secrets.token = token;
  if (kind === "command" && typeof environment === "string") secrets[LINES] = environment;
  else if (environment !== undefined) params[ENVIRONMENT] = environment;
  return { slot, params, secrets };
}

/** What a unit's values come to as a connection's parameters: its name isn't one. */
const paramsOf = ({ slot: _, ...params }: Record<string, unknown>) => params;

/** The provider's exports: `unit.provider@1` as `provider`, and `capability.provider@1` as `capabilities`. */
export const providerExports = { provider: unitProvider, capabilities: capabilityProvider };

/** What the provider end calls, handed to it by the module's start. */
export interface ProviderCalls {
  /**
   * Make a connection to a server of `kind`, kept privately with its secrets: as a unit, or as a
   * capability on `agent`. What doesn't fit its kind is said, and nothing is made.
   */
  make(
    kind: string,
    params: Record<string, unknown>,
    secrets: Secrets,
    name: string,
    agent?: string,
  ): Promise<{ connection: string; target: string } | { why: string }>;
  /** The connection held under `id`; refused `unknown` for one it doesn't hold. */
  held(id: string): ServerConnection;
  /** The agent a connection is mounted on, as a capability: none for one made as a unit. */
  agentOf(id: string): string | undefined;
  /** Close a connection's Actor and let its server go; its kept secrets go with it. */
  takeOff(connection: string): Promise<Record<string, never>>;
  /** What an Actor is named on the Hub. */
  nameOf(actorId: string): Promise<string>;
}

/** Implement the provider's two exports, each connection being a unit's instance or a mount. */
export function offer(
  exports: {
    provider: Export<typeof unitProvider>;
    capabilities: Export<typeof capabilityProvider>;
  },
  { make, held, agentOf, takeOff, nameOf }: ProviderCalls,
) {
  exports.provider.implement({
    units: () => ({ units: UNITS }),
    skill: () => {
      throw new Refused("unknown", "These units come with no skill.");
    },
    check({ unit, values, secrets }) {
      // Only whether a token is there matters, and a check never holds its value.
      const given = secrets.includes("token") ? { token: "given" } : {};
      const { why } = parseConnection(unit, paramsOf(values), given);
      return { problems: why ? [{ message: why }] : [] };
    },
    async apply({ unit: kind, values, secrets, name }) {
      const made = await make(kind, paramsOf(values), secrets, name);
      if ("why" in made) throw new Refused("invalid", made.why);
      // The instance is the connection: one made before units had no other id.
      return {
        instance: made.connection,
        connections: [
          { slot: String(values.slot), connection: made.connection, target: made.target },
        ],
        results: [],
      };
    },
    async status({ instance }) {
      const status = await held(instance).status();
      return {
        state: status.state,
        ...(status.detail ? { detail: status.detail } : {}),
        connections: [{ ...status, connection: instance }],
      };
    },
    live: () => {
      throw new Refused("unknown", "A connection has nothing to open live.");
    },
    remove: ({ instance: connection }) => takeOff(connection),
  });

  /** The mount, if the agent holds it: its connection is the mount. */
  const mountOf = (agent: string, mounted: string) => {
    if (agentOf(mounted) !== agent)
      throw new Refused("unknown", `${agent} has nothing mounted as ${mounted} here.`);
    return held(mounted);
  };
  exports.capabilities.implement({
    capabilities: () => ({ capabilities: CAPABILITIES }),
    skill: () => {
      throw new Refused("unknown", "These capabilities come with no skill.");
    },
    async mount({ agent, capability: kind, arguments: given }) {
      const capability = CAPABILITIES.find((one) => one.id === kind);
      if (!capability) throw new Refused("unknown", `This provider makes no capability ${kind}.`);
      const { slot, params, secrets } = fromArguments(kind, given);
      if (typeof slot !== "string" || !slot)
        return { problems: [{ path: "/slot", message: "Name must be given." }] };
      // Named, as its agent is named.
      const agentName = await nameOf(agent);
      const made = await make(
        kind,
        params,
        secrets,
        `${agentName}: ${capability.title}`.slice(0, 128),
        agent,
      );
      if ("why" in made) return { problems: [{ message: made.why }] };
      return {
        mounted: made.connection,
        made: { connections: [{ slot, connection: made.connection, target: made.target }] },
      };
    },
    async status({ agent, mounted }) {
      const { state, detail } = await mountOf(agent, mounted).status();
      // Connecting is down for now, with why; down says the server's words.
      if (state === "connected") return { state: "mounted" };
      return {
        state: "down",
        detail: (detail ?? (state === "connecting" ? "Connecting to its server." : "")).slice(
          0,
          2000,
        ),
      };
    },
    async unmount({ agent, mounted }) {
      mountOf(agent, mounted);
      return takeOff(mounted);
    },
  });
}
