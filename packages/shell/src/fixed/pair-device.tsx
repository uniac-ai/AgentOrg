import { useCallback, useEffect, useRef, useState } from "react";
import { api, useConnection, useLoad, useSettings } from "../data.ts";
import { Button } from "../ui/button.tsx";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "../ui/select.tsx";
import { rowClass, Section } from "./parts.tsx";

const ROLES = {
  desktop: ["Desktop app", "Owner access and execution on the paired Mac."],
  "desktop-computer": [
    "Desktop app with work folders",
    "Owner access and execution. Turn on work folders on the paired Mac.",
  ],
  provider: ["Execution provider", "Execution only. No owner access."],
  frontend: ["Frontend", "Owner access to agents, chats and settings."],
} as const;
type Role = keyof typeof ROLES;

export function PairDevice() {
  const connection = useConnection();
  const { open, listing } = useSettings();
  if (!open || connection !== "open") return null;
  return <DeviceChoices key={String(listing)} />;
}

/** Only a fresh coordinator response can offer the additional role. Keep no list of devices. */
function DeviceChoices() {
  const access = useLoad(async () => {
    const reply = await api.call<{ computer?: true }>("$devices", "list");
    return { folders: reply.computer === true };
  }, []);
  const [role, setRole] = useState<Role>("desktop");
  if (!access.value) return null;
  const roles = Object.entries(ROLES).filter(
    ([id]) => id !== "desktop-computer" || access.value?.folders,
  );
  return (
    <Section title="Pair a device">
      <div
        className={`${rowClass(false)} grid-cols-[minmax(0,1fr)_auto] tight:grid-cols-1 tight:gap-y-2`}
      >
        <span>Device</span>
        <Select value={role} onValueChange={(next) => setRole(next as Role)}>
          <SelectTrigger aria-label="Device" className="min-w-44">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {roles.map(([id, [title]]) => (
              <SelectItem key={id} value={id}>
                {title}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>
      <Invitation role={role} key={role} />
    </Section>
  );
}

/** One deliberate reveal. No storage, clipboard writes, navigation or automatic reissue. */
function Invitation({ role }: { role: Role }) {
  const [shown, show] = useState<{ code: string; origin: string }>();
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const request = useRef(0);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const hide = useCallback(() => {
    request.current++;
    clearTimeout(timer.current);
    show(undefined);
    setBusy(false);
  }, []);
  useEffect(() => {
    window.addEventListener("pagehide", hide);
    return () => {
      window.removeEventListener("pagehide", hide);
      request.current++;
      clearTimeout(timer.current);
    };
  }, [hide]);
  async function invite() {
    if (busy) return;
    const ticket = ++request.current;
    setBusy(true);
    setFailed(false);
    // Count from the request, never extending the Gateway's two-minute lifetime by latency.
    timer.current = setTimeout(hide, 120_000);
    try {
      const reply = await api.call<{ origin: string; code: string }>("$devices", "invite", {
        role,
      });
      if (ticket === request.current && api.connection === "open") show(reply);
    } catch {
      if (ticket === request.current) {
        clearTimeout(timer.current);
        setFailed(true);
      }
    } finally {
      if (ticket === request.current) setBusy(false);
    }
  }
  return (
    <>
      <div
        className={`${rowClass(false)} grid-cols-[minmax(0,1fr)_auto] tight:grid-cols-1 tight:gap-y-2`}
      >
        <p
          className={`text-[13px] ${role === "provider" ? "text-muted-foreground" : "text-[var(--warn)]"}`}
        >
          {ROLES[role][1]}
        </p>
        {shown ? (
          <Button size="sm" variant="ghost" onClick={hide}>
            Hide code
          </Button>
        ) : (
          <Button size="sm" className="rounded-full" disabled={busy} onClick={invite}>
            Get pairing code
          </Button>
        )}
      </div>
      {failed && <p role="alert">Couldn’t get a pairing code.</p>}
      {shown && (
        <div className="grid min-w-0 gap-1 rounded-xl bg-[var(--hover)] p-3 text-[13px]">
          <span className="text-muted-foreground">Coordinator address</span>
          <code className="select-all wrap-anywhere">{shown.origin}</code>
          <span className="mt-2 text-muted-foreground">
            Pairing code · One use · Expires in two minutes
          </span>
          <code className="select-all wrap-anywhere">{shown.code}</code>
        </div>
      )}
    </>
  );
}
