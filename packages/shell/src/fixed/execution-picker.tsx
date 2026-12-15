import { ChevronDownIcon } from "lucide-react";
import { useBuilding } from "./building.tsx";
import { currentOffer, offersFor, providerLabel } from "./stack.ts";

/** The selected label wraps independently of the native control, including a duplicate's suffix. */
export function ExecutionPicker() {
  const { draft, catalog, current, setExecutor } = useBuilding();
  if (!draft) return null;
  const options = offersFor(draft, catalog);
  const active = currentOffer(draft, catalog);
  const held = draft.execution;
  const peers = !active && held ? [...options, held.offer] : options;
  const label = held?.label ?? "None";
  return (
    <div className="flex w-full min-w-0 items-center px-3 py-3.5 [@media(max-height:540px)]:py-2 md:pr-6">
      <span className="relative inline-flex min-h-7 min-w-0 items-center gap-1.5 rounded-[14px] bg-[var(--hover)] py-[5px] pr-2.5 pl-2 text-[13px] leading-[18px] text-muted-foreground has-focus-visible:ring-2 has-focus-visible:ring-ring/50 has-enabled:hover:bg-[var(--selected)] has-enabled:hover:text-foreground">
        <span aria-hidden className="min-w-0 text-balance wrap-anywhere">
          {label.replace(" · ", "\u00a0·\u00a0")}
        </span>
        <ChevronDownIcon aria-hidden className="size-3.5 shrink-0" />
        <select
          aria-label="Execution provider"
          title={label}
          className="absolute inset-0 size-full cursor-pointer appearance-none opacity-0 disabled:cursor-default"
          disabled={!current() || !options.length}
          value={active?.choice.executor ?? ""}
          onChange={(event) => {
            const pick = options.find((o) => o.choice.executor === event.currentTarget.value);
            if (pick && current()) setExecutor(pick);
          }}
          onPointerDown={() => {
            if (active && current() && !held?.pinned) setExecutor(active);
          }}
          onKeyDown={(event) => {
            if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
            // Keep Enter from submitting the card. Space opens the native picker.
            if (event.key === "Enter") event.preventDefault();
            const index = active ? options.indexOf(active) : -1;
            const next =
              event.key === "ArrowDown"
                ? index + 1
                : event.key === "ArrowUp"
                  ? index - 1
                  : event.key === "Home"
                    ? 0
                    : event.key === "End"
                      ? options.length - 1
                      : undefined;
            if (next === undefined) return;
            event.preventDefault();
            const pick = options[Math.max(0, Math.min(options.length - 1, next))];
            if (pick && current()) setExecutor(pick);
          }}
        >
          {!active && (
            <option value="" disabled>
              {label}
            </option>
          )}
          {options.map((offer) => (
            <option key={offer.choice.executor} value={offer.choice.executor}>
              {providerLabel(offer, peers)}
            </option>
          ))}
        </select>
      </span>
    </div>
  );
}
