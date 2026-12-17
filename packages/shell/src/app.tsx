import { useEffect, useRef, useState } from "react";
import { api, useConnection, useLoad } from "./data.ts";
import type { LoginStatus } from "./fixed/login.tsx";
import { Offline, useOffline } from "./fixed/offline.tsx";
import { CopyCommand } from "./fixed/parts.tsx";
import { PlanNotice } from "./fixed/plan.tsx";
import { FixedShell } from "./fixed/shell.tsx";

/** The person's store key that says the plan notice was shown. */
const PLAN_NOTICE = "ui/plan-notice";

/** The shell: this tab signed out of AgentOrg, or the person's agents. */
export function App() {
  const connection = useConnection();
  if (connection === "signed-out") return <SignedOut />;
  return <SignedIn />;
}

/** A tab can lose its sign-in on desktop, a paired frontend or the command line. */
function SignedOut() {
  return (
    <div
      data-shell
      data-ui="fixed"
      className="grid h-full min-h-0 w-full place-items-center bg-[var(--canvas)] text-[15px] leading-[1.5] text-foreground"
    >
      <main
        aria-label="Signed out"
        className="flex max-w-[420px] flex-col items-center gap-4 px-6 text-center"
      >
        <h1 className="text-[22px] font-semibold tracking-tight">AgentOrg</h1>
        <p className="text-[15px] text-balance text-muted-foreground">
          This tab is no longer signed in. Open the dashboard again from AgentOrg.
        </p>
        <fieldset aria-labelledby="cli-label" className="flex flex-col items-center gap-1.5">
          <span id="cli-label" className="text-[13px] text-muted-foreground">
            For command-line users
          </span>
          <CopyCommand command="agentorg open" />
        </fieldset>
      </main>
    </div>
  );
}

function SignedIn() {
  // A binding made or removed may be the login's, and ChatGPT's process may have connected since:
  // read it again then too.
  const login = useLoad(
    () => api.call<LoginStatus>("login", "status"),
    ["login", "bindings", "actors"],
  );
  // Before sign-in has loaded, out of reach, the same notice as over the shell.
  const offline = useOffline();
  // Unbound (or unreachable): nothing to sign in to, and no account row.
  const status = login.error ? undefined : login.value;
  const [planSignedIn, reportPlan] = useState(false);
  const signedIn = status?.state === "signed_in" || planSignedIn;
  const [notice, setNotice] = useState(false);
  const told = useRef(false);
  useEffect(() => {
    if (!signedIn || told.current) return;
    told.current = true;
    // OpenAI's rule: once, after sign-in, the person is told requests use their plan.
    void api
      .call<{ value?: unknown }>("store", "get", { key: PLAN_NOTICE })
      .then(async ({ value }) => {
        if (value !== undefined) return;
        await api.call("store", "set", { key: PLAN_NOTICE, value: true });
        setNotice(true);
      })
      .catch(() => {});
  }, [signedIn]);
  if (!login.loaded) return offline ? <Offline /> : null;
  return (
    <PlanNotice.Provider value={reportPlan}>
      <FixedShell login={status} notice={notice} dismiss={() => setNotice(false)} />
    </PlanNotice.Provider>
  );
}
