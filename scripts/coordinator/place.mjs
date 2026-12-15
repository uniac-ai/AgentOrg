// Local owner operations. No agent, executor or model credentials cross this interface.
import { closeSync, fstatSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { throughApp } from "@agentorg/person-cli";
import WebSocket from "ws";

/** No terminal, regular file or public output stream can receive a one-use invitation. */
export function invitePipe(role) {
  const target = fstatSync(3);
  if (
    !["provider", "frontend", "desktop"].includes(role) ||
    !(target.isFIFO() || target.isSocket())
  )
    throw new Error("Select a device role and provide a private pipe on descriptor 3.");
  return ({ origin, code }) => {
    try {
      writeFileSync(3, `${JSON.stringify({ origin, code })}\n`);
    } finally {
      closeSync(3);
    }
  };
}

// throughApp prints successful responses. The owner's invite must stay on the private pipe.
function issue(url, token, role) {
  const send = invitePipe(role);
  return new Promise((done, fail) => {
    const socket = new WebSocket(`${url.replace(/^http/, "ws")}/api`, {
      headers: { Authorization: `Bearer ${token}` },
      followRedirects: false,
    });
    const refuse = () => {
      clearTimeout(timer);
      socket.terminate();
      fail(new Error("The coordinator could not issue an invitation."));
    };
    const timer = setTimeout(refuse, 10_000);
    socket.once("error", refuse);
    socket.once("close", refuse);
    socket.once("open", () =>
      socket.send(
        JSON.stringify({
          op: "call",
          id: 1,
          slot: "$devices",
          method: "invite",
          input: { role },
        }),
      ),
    );
    socket.once("message", (data) => {
      try {
        const { id, result } = JSON.parse(String(data));
        if (id !== 1 || !result?.origin || !result.code) return refuse();
        send(result);
        clearTimeout(timer);
        socket.off("close", refuse);
        socket.close();
        done();
      } catch {
        refuse();
      }
    });
  });
}

export async function place({ home, agent, executor, invite, devices, revoke }) {
  if (
    !home ||
    ((agent !== undefined || executor !== undefined) && (!agent || !executor)) ||
    [agent, invite, devices, revoke].filter((v) => v !== undefined).length > 1 ||
    ![revoke, invite].every((v) => v === undefined || v)
  )
    throw new Error("Use --home DIR [--agent AGENT_ID --executor EXECUTOR_ID].");
  const read = (file) => readFileSync(join(resolve(home), file), "utf8").trim();
  if (read(".agentorg-coordinator") !== "1") throw new Error("Use a coordinator home.");
  const { url } = JSON.parse(read("app.json"));
  if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(url)) throw new Error("A local coordinator is required.");
  const token = read("cli-token");
  if (invite) return issue(url, token, invite);
  const call =
    devices || revoke
      ? {
          slot: "$devices",
          method: revoke ? "revoke" : "list",
          input: revoke ? { id: revoke } : {},
        }
      : {
          slot: "placement",
          method: agent ? "move" : "list",
          input: agent ? { agent, executor } : {},
        };
  if ((await throughApp({ url, token }, call)) === "unreachable")
    throw new Error("Start the coordinator with this home first.");
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { values } = parseArgs({
    options: {
      home: { type: "string" },
      agent: { type: "string" },
      executor: { type: "string" },
      devices: { type: "boolean" },
      invite: { type: "string" },
      revoke: { type: "string" },
    },
  });
  await place(values);
}
