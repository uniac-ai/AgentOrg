// Only the connection and target that started a pending sign-in may cancel it.
import type { providerLogin } from "@agentorg/interfaces";
import { createContext, useContext, useEffect, useLayoutEffect, useRef, useState } from "react";
import { z } from "zod";
import { api, catalogVersion, planVersion, refreshPlans, useLoad } from "../data.ts";
import { Button } from "../ui/button.tsx";
import type { Offer } from "./stack.ts";

type Target = { choice: Offer["choice"] } | { agent: string };
type PlanStatus =
  | z.output<typeof providerLogin.methods.status.output>
  | { state: "pending"; attempt?: never }
  | { state: "unsupported" };

/** The same once-per-owner notice as a legacy plan, only after a confirmed sign-in. */
export const PlanNotice = createContext<((signedIn: true) => void) | undefined>(undefined);

export function usePlan(target: Target | undefined) {
  const key = JSON.stringify(target);
  const [failed, setFailed] = useState<string>();
  const pending = useRef(false);
  const [busy, setBusy] = useState(false);
  const read = useLoad(
    async () => {
      if (!target) return;
      const stamp = catalogVersion();
      const version = planVersion();
      const status = await api.call<PlanStatus>("$plan", "status", target);
      const attempt =
        status.state === "pending" && status.attempt && z.regexes.uuid4.test(status.attempt)
          ? status.attempt
          : undefined;
      return { stamp, key, state: status.state, attempt, version };
    },
    ["catalog", "plan"],
    [key],
  );

  // Never show the last provider's state for a different executor, revision or agent.
  const current = () =>
    api.connection === "open" &&
    read.value?.stamp === catalogVersion() &&
    read.value.key === key &&
    read.value.version === planVersion();
  const value = current() ? read.value : undefined;
  const state = value?.state;
  const attempt = value?.attempt;
  const live = useRef(value);
  useLayoutEffect(() => {
    live.current = value;
    return () => {
      live.current = undefined;
    };
  }, [value]);
  const report = useContext(PlanNotice);
  useEffect(() => {
    if (state === "signed_in") report?.(true);
  }, [state, report]);
  const connect = state === "signed_out" || state === "failed" || state === "ineligible";
  const act = async (method: "start" | "cancel" | "logout") => {
    if (!target || !value || live.current !== value || !current() || pending.current) return;
    if (
      (method === "start" && !connect) ||
      (method === "cancel" && !attempt) ||
      (method === "logout" && state !== "signed_in")
    )
      return;
    pending.current = true;
    setBusy(true);
    setFailed(undefined);
    try {
      // The original button supplies both the target and the operation. A newer status
      // cannot retarget an in-flight cancellation.
      await api.call("$plan", method, method === "cancel" ? { ...target, attempt } : target);
    } catch {
      if (live.current === value && current()) setFailed(key);
    } finally {
      pending.current = false;
      setBusy(false);
      refreshPlans();
    }
  };
  return {
    state,
    busy,
    current,
    ready: state === "signed_in" || state === "unsupported",
    needsLogin: connect || state === "pending",
    problem:
      target && read.error
        ? "Couldn’t check ChatGPT."
        : state === "ineligible"
          ? "This account can’t use its ChatGPT plan here."
          : state === "failed" || (key && key === failed && state !== "pending")
            ? "Couldn’t update ChatGPT."
            : undefined,
    start: () => act("start"),
    cancel: attempt ? () => act("cancel") : undefined,
    logout: () => act("logout"),
  };
}

/** A button, never a submit control. Typing Enter in a draft must not start sign-in. */
export function ConnectPlan({
  plan,
  name,
  onStart,
  className,
}: {
  plan: ReturnType<typeof usePlan>;
  name: string;
  onStart?: () => void;
  className: string;
}) {
  const waiting = plan.state === "pending";
  const observing = waiting && !plan.cancel;
  const label = waiting ? "Cancel sign-in" : "Continue with ChatGPT";
  return (
    <Button
      type="button"
      className={className}
      aria-label={`${observing ? "Connecting to ChatGPT" : label} on ${name}`}
      disabled={observing || plan.busy || !plan.current()}
      onClick={() => {
        if (!plan.current()) return;
        if (waiting) {
          void plan.cancel?.();
          return;
        }
        onStart?.();
        void plan.start();
      }}
    >
      {observing ? "Connecting…" : label}
    </Button>
  );
}

/** The Gateway resolves the agent’s own model binding, even if a different executor is first. */
export function AgentPlan({ agent, name }: { agent: string; name: string }) {
  const plan = usePlan({ agent });
  if (!plan.needsLogin) return null;
  return (
    <div className="mt-3 flex flex-wrap items-center gap-3">
      <ConnectPlan plan={plan} name={name} className="h-8 rounded-full px-4" />
      {plan.problem && (
        <p role="alert" className="text-[13px] text-[var(--bad)]">
          {plan.problem}
        </p>
      )}
    </div>
  );
}
