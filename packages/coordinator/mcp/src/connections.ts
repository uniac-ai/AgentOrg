// The connections part: each connection as an Actor on the Hub, offering its server's tools as
// `tools@1`.
import { tools } from "@agentorg/interfaces";
import type { Log } from "@agentorg/sdk";
import { connect, type Client as HubClient } from "@agentorg/sdk/client";
import { type Groups, ServerConnection, type Timing } from "./connection.js";
import type { Secrets, Spec } from "./kinds.js";

export type { Groups, Timing } from "./connection.js";

/**
 * One connection to one MCP server, and its Actor. The Actor stays on the Hub while the server
 * comes and goes: the connection is kept up, tried again after a backoff when it ends, and says
 * `changed` whenever the tools it can offer change, that being up or down too.
 */
export class Connection extends ServerConnection {
  #hub: HubClient<Record<never, never>, { tools: typeof tools }> | undefined;

  /**
   * `hide` names tools of the server that are never offered or run through this connection.
   * `groups` is how its server puts what a call starts in a caller's group and stops a group, an
   * extension of the server's own, named by whoever makes the connection: with none, a call's
   * group is not passed on and a stop ends nothing.
   */
  constructor(
    spec: Spec,
    secrets: Secrets,
    log: Log,
    timing: Timing = {},
    hide: readonly string[] = [],
    groups?: Groups,
    /** For a url: where its server is now, looked at again at each try, for one that moves. */
    where?: () => string | undefined,
  ) {
    super(spec, secrets, log, timing, hide, groups, where);
    this.onChanged(() => this.#hub?.exports.tools.emit("changed", {}));
  }

  /** Join the Hub as the connection's Actor, offering its tools. */
  async join(hub: { hubUrl: string; actorId: string; credential: string }) {
    this.#hub = await connect({
      ...hub,
      exports: { tools },
      log: this.log,
      start: (ctx) => {
        ctx.exports.tools.implement({
          list: () => ({ tools: this.listTools() }),
          call: ({ name, arguments: args, group }) => this.callTool(name, args, group),
          stop: ({ group }) => this.stopGroup(group),
        });
      },
    });
  }

  /** End it: the server is let go and the Actor leaves the Hub. */
  override async end() {
    await super.end();
    this.#hub?.close();
  }
}
