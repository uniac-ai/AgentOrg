import type { IncomingMessage, ServerResponse } from "node:http";
import type { WebSocket } from "ws";
import type { PersonSide } from "./api.js";
import { denied } from "./devices.js";
import { type Enrollment, fields } from "./enrollment.js";
import type { SignIn } from "./signin.js";

export function deviceCall(devices: Enrollment | undefined, method: string, input: unknown) {
  if (!devices) throw denied();
  switch (method) {
    case "invite":
      return devices.invite(fields(input, "role").role);
    case "list":
      return devices.list();
    case "revoke":
      return devices.revoke(input);
    default:
      throw denied();
  }
}

/** The desktop's local command has no general person channel or invitation authority. */
export function deviceCommands(devices: Enrollment | undefined): PersonSide {
  return {
    async call(slot, method, input) {
      if (slot !== "$devices" || (method !== "list" && method !== "revoke")) throw denied();
      if (method === "list") fields(input);
      return deviceCall(devices, method, input);
    },
    subscribe() {
      throw denied();
    },
  };
}

export async function pair(
  devices: Enrollment,
  request: IncomingMessage,
  response: ServerResponse,
  read: (request: IncomingMessage) => Promise<string>,
) {
  response.setHeader("Cache-Control", "no-store");
  if (
    request.method !== "POST" ||
    request.headers.origin !== undefined ||
    request.headers.authorization !== undefined ||
    request.headers["content-type"] !== "application/json"
  )
    return void response.writeHead(403).end();
  try {
    const input: unknown = JSON.parse(await read(request));
    let result: unknown;
    switch (request.url) {
      case "/provider/identity":
        result = devices.identify(input);
        break;
      case "/provider/computer":
        result = devices.activate(input);
        break;
      case "/provider/enroll":
        result = devices.claim(input);
        break;
      case "/provider/ready":
        result = await devices.ready(input);
        break;
      case "/provider/resolve":
        result = devices.resolve(input);
        break;
      case "/provider/open":
        result = devices.open(input);
        break;
      case "/provider/retire":
        result = devices.retire(input);
        break;
      default:
        return void response.writeHead(404).end();
    }
    response.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify(result));
  } catch {
    response.writeHead(403).end();
  }
}

/** A tab, including its live pipes, is subordinate to the device that signed it in. */
export function ownerSockets(signIn: SignIn) {
  const owners = new Map<WebSocket, string>();
  function admit(socket: WebSocket, session: unknown, origin: string) {
    const owner = signIn.owner(session, origin);
    if (!owner) return false;
    if (owner.sockets) {
      const end = () => socket.terminate();
      owner.sockets.add(end);
      socket.once("close", () => owner.sockets?.delete(end));
    } else if (owner.device) {
      owners.set(socket, owner.device);
      socket.once("close", () => owners.delete(socket));
    }
    return true;
  }
  function revoke(id: string) {
    for (const [socket, device] of owners) if (device === id) socket.terminate();
  }
  return { admit, revoke };
}
