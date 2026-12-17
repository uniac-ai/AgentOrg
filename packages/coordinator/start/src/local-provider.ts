// Only local desktop composition can initialize a fresh pair. Returning actors
// always rely on existing authority and ordinary non-granting discovery.
import type { Hub } from "@agentorg/hub";
import {
  agentExecution,
  capabilityProvider,
  llmSession,
  PERSON,
  providerLogin,
} from "@agentorg/interfaces";
import { describeInterface } from "@agentorg/sdk";
import type { AgentData } from "./data.js";
import type { Executors } from "./executors.js";
import { localIdentity } from "./local-identity.js";
import type { ProgramKit } from "./programs.js";
import { roleBindings } from "./roles.js";

type Kit = Pick<ProgramKit, "dirOf">;
type Start = (identity: ProgramKit["identity"]) => Promise<{ chatgpt: string; executor: string }>;
export type LocalProvider = (kit: Kit, start: Start) => Promise<void>;
const roles = ["execution", "capabilities"] as const;
const expected = {
  plan: describeInterface(providerLogin),
  session: describeInterface(llmSession),
  execution: describeInterface(agentExecution),
  capabilities: describeInterface(capabilityProvider),
};
const refused = () => new Error("The local provider setup could not be verified.");

export async function startLocalProvider(
  hub: Hub,
  placement: string,
  data: Pick<AgentData, "localSetup" | "stageLocal">,
  executors: Pick<Executors, "register" | "ready">,
  kit: Kit,
  start: Start,
) {
  const { state } = hub;
  const { receipt, identity, check, accountEmpty } = localIdentity(state, data, kit.dirOf);
  function granted(account: string, worker: string) {
    const model = state.binding(worker, "model");
    return (
      model?.provider === account &&
      model.export === "session" &&
      !model.exposed &&
      !model.mismatched &&
      roleBindings(state.bindings(PERSON), PERSON, account, ["plan"]).complete &&
      roleBindings(state.bindings(placement), placement, worker, roles).complete
    );
  }
  // A prior account can only return with a verified pair. A spent grant may
  // already have allowed sign-in before an interruption in discovery.
  if (
    !accountEmpty() &&
    receipt.phase !== "complete" &&
    (!receipt.chatgpt || !receipt.executor || !granted(receipt.chatgpt, receipt.executor))
  )
    throw refused();

  const { chatgpt, executor } = await start(identity);
  check(chatgpt, executor);
  if (receipt.phase === "complete") return;

  const compatible = (id: string, name: keyof typeof expected) => {
    const actual = state.declaration(id, "export", name)?.iface;
    return actual?.id === expected[name].id && actual.hash === expected[name].hash;
  };
  const connected = () =>
    hub.connected(placement) &&
    hub.connected(chatgpt) &&
    hub.connected(executor) &&
    compatible(chatgpt, "plan") &&
    compatible(chatgpt, "session") &&
    compatible(executor, "execution") &&
    compatible(executor, "capabilities");
  let retired = false;
  const validate = () => {
    check(chatgpt, executor);
    if (retired || !connected() || !granted(chatgpt, executor)) throw refused();
    return chatgpt;
  };
  const offRemoved = state.onBindingsRemoved((removed) => {
    if (
      removed.some(
        (b) =>
          (b.consumer === executor && b.slot === "model") ||
          (b.consumer === PERSON && b.provider === chatgpt && b.export === "plan") ||
          (b.consumer === placement &&
            b.provider === executor &&
            roles.some((role) => role === b.export)),
      )
    )
      retired = true;
  });
  const offDisconnect = hub.onDisconnected((id) => {
    if (id === executor || id === chatgpt || id === placement) retired = true;
  });
  try {
    if (!connected()) throw refused();
    // Only the Hub can prove both fresh rights and consume them with all four
    // grants. If either right is spent no callback runs. Validate in either case.
    state.initializeExposures(
      PERSON,
      {
        provider: executor,
        peer: chatgpt,
        to: placement,
        exports: roles,
      },
      () => {
        if (!accountEmpty()) throw refused();
        state.bind(PERSON, {
          consumer: executor,
          slot: "model",
          provider: chatgpt,
          export: "session",
        });
        state.expose(PERSON, { provider: chatgpt, to: PERSON, export: "plan" });
        validate();
      },
    );
    validate();
    // Check once more immediately before recording the pair and registration.
    await executors.register(executor, true, validate);
    if (!(await executors.ready(executor))) throw refused();
    validate();
  } finally {
    offDisconnect();
    offRemoved();
  }
}
