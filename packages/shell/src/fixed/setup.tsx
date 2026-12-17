// What an agent is made of, and the way to delete it: a sheet from the side of its page.
import { ChevronRightIcon, MoreHorizontalIcon, PlusIcon, XIcon } from "lucide-react";
import { useRef, useState } from "react";
import { api, catalogVersion, go, openSettings, type SettingsSection, useLoad } from "../data.ts";
import { Button } from "../ui/button.tsx";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "../ui/collapsible.tsx";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "../ui/dialog.tsx";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "../ui/dropdown-menu.tsx";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "../ui/select.tsx";
import { useBuilding } from "./building.tsx";
import { shortUrl } from "./calls.ts";
import {
  type AgentEntry,
  getAgent,
  listConnections,
  listSkills,
  type Mcp,
  REFRESH_MS,
  slotFor,
  useAct,
  useEvery,
} from "./data.ts";
import { ConfirmDelete } from "./delete-dialog.tsx";
import { Nothing, Section, TroubleDot, WhereIcon } from "./parts.tsx";
import { usePlan } from "./plan.tsx";
import { answersOf, type CatalogUnit, type Secrets, unitInput, type Values } from "./stack.ts";
import { type Applied, replaceUnit, UnitWindow } from "./unit-window.tsx";
import { useAgents } from "./watch.tsx";

/** The picker's value for no model chosen: the provider's default. */
const DEFAULT = "default";

// An owner-only offer is scoped to one existing agent and one live Mac. Its provider
// reference is used for Add only. It never enters the portable catalog or a draft.
type Mac = { provider: string; name: string };
type FolderSetup = {
  folders: Mac[];
  held?: { instance: string; name: string; available: boolean };
};
const permission = (agent: string, mac: string) =>
  `Let ${agent} read and edit files in its own folder on ${mac}.`;
const workFolder = (agent: string, mac: Mac): CatalogUnit => ({
  provider: mac.provider,
  providerName: mac.name,
  id: "work-folder",
  title: "Agent work folder",
  description: permission(agent, mac.name),
  once: true,
  form: [],
  needs: [],
  gives: { slots: [{ name: "work_folder" }], skills: [], results: [] },
});

export function Setup({
  agent,
  open,
  onClose,
}: {
  agent: AgentEntry;
  open: boolean;
  onClose(): void;
}) {
  const [deleting, setDeleting] = useState(false);
  return (
    <>
      <Dialog open={open} onOpenChange={(next) => !next && onClose()}>
        <DialogContent className="window top-2 right-2 bottom-2 left-auto flex w-[460px] max-w-[calc(100%-1rem)] translate-x-0 translate-y-0 flex-col gap-0 rounded-2xl bg-background p-0 ring-0 sm:max-w-[460px] data-open:zoom-in-100 data-closed:zoom-out-100 data-open:slide-in-from-right-8 data-closed:slide-out-to-right-8">
          <DialogHeader className="h-14 shrink-0 justify-center px-5">
            <DialogTitle className="text-[17px]">{agent.name}'s setup</DialogTitle>
            <DialogDescription className="sr-only">What {agent.name} is made of</DialogDescription>
          </DialogHeader>
          <Made key={agent.agent} agent={agent} onLeave={onClose} />
          <div className="flex h-14 shrink-0 items-center border-t px-5">
            <Button
              variant="ghost"
              className="-ml-2.5 text-[var(--bad)]"
              onClick={() => setDeleting(true)}
            >
              Delete {agent.name}…
            </Button>
          </div>
        </DialogContent>
      </Dialog>
      <ConfirmDelete
        name={agent.name}
        open={deleting}
        onOpenChange={setDeleting}
        onDelete={() => api.call("agents", "remove", { agent: agent.agent })}
        onDeleted={() => go({ screen: "team" })}
      >
        Its chats and what was created for it go with it. Connections you made and your skills stay.
        This can't be undone.
      </ConfirmDelete>
    </>
  );
}

/**
 * What it's made of, read again while the sheet is open and after each change. `onLeave` puts the
 * setup away for Settings, where what isn't made yet is.
 */
function Made({ agent: entry, onLeave }: { agent: AgentEntry; onLeave(): void }) {
  const id = entry.agent;
  const tick = useEvery(REFRESH_MS);
  const [changed, setChanged] = useState(0);
  const { catalog } = useBuilding();
  // It opens on what the page already read, and a read that fails keeps what the last one said.
  const read = useLoad(() => getAgent(id), ["actors", "bindings"], [id, tick, changed]).value;
  const last = useRef(useAgents().byId.get(id)?.detail);
  if (read) last.current = read;
  const agent = last.current;
  const skills = useLoad(listSkills, [], [changed]).value;
  const connections = useLoad(listConnections, ["actors", "bindings"], [changed]).value;
  const setup = useLoad(
    async () => {
      const stamp = catalogVersion();
      const result = await api.call<FolderSetup>("$catalog", "units", { agent: id });
      return { ...result, stamp, changed };
    },
    ["catalog"],
    [id, changed],
  ).value;
  const act = useAct();
  /** The unit being added, or changed with what it was built from. */
  const [editing, setEditing] = useState<{
    unit: CatalogUnit;
    values: Values;
    applied?: Applied;
    folderFor?: Pick<AgentEntry, "agent" | "name">;
  }>();
  if (!agent) return <div className="flex-1" />;

  const change = (method: string, input: Record<string, unknown>) =>
    act.run(
      () => api.call("agents", method, { agent: id, ...input }),
      () => setChanged((was) => was + 1),
    );
  // A unit changed is taken out and put back as answered now; refused, the page says why.
  const rebuild = (applied: Applied, unit: CatalogUnit, values: Values, secrets: Secrets) =>
    act.run(async () => {
      try {
        const at = agent.units.findIndex((one) => one.instance === applied.instance);
        await replaceUnit(id, applied, at, unit, values, secrets, {
          base: { provider: entry.provider, creatable: entry.creatable },
          units: agent.units,
        });
      } finally {
        setChanged((was) => was + 1);
      }
    });
  const exposed = new Set(agent.mcp.map((m) => m.connection));
  const offered = (connections ?? []).filter(
    (c) => !c.origin?.madeFor && !exposed.has(c.connection),
  );
  const has = new Set(agent.skills.map((s) => s.name));
  const spare = (skills ?? []).filter((s) => !has.has(s.name));
  const template = catalog.templates.find((t) => t.id === entry.template)?.title;
  // What can be added: any unit, but one an agent holds at most once only while it has none.
  const addable = catalog.units.filter(
    (unit) =>
      !unit.once || !agent.units.some((a) => a.provider === unit.provider && a.unit === unit.id),
  );
  // A change can arrive between the last render and the click. Only the exact offer
  // still confirmed for the displayed agent and Mac can be sent to management.
  const current = () =>
    api.connection === "open" &&
    setup?.stamp === catalogVersion() &&
    setup.changed === changed &&
    agent.agent === id &&
    agent.name === entry.name &&
    !act.busy;
  const folders = current() && !setup?.held ? (setup?.folders ?? []) : [];
  const target = editing?.folderFor !== undefined ? editing.unit : undefined;
  const canSave = () =>
    !target ||
    (current() &&
      editing?.folderFor?.agent === id &&
      editing.folderFor.name === agent.name &&
      folders.some((mac) => mac.provider === target.provider && mac.name === target.providerName));
  return (
    <div className="no-bar flex min-h-0 flex-1 flex-col gap-7 overflow-y-auto px-5 pb-5">
      {act.failed && (
        <p role="alert" className="text-[13px] text-[var(--bad)]">
          {act.failed}
        </p>
      )}
      <Section
        title={template ? `Built from ${template}` : "Built from"}
        action={
          <AddMenu
            label="Add a unit"
            items={[
              ...addable.map((unit) => ({ id: keyOf(unit), name: unit.title })),
              ...folders.map((mac) => ({
                id: mac.provider,
                name: `Agent work folder${folders.length > 1 ? ` · ${mac.name}` : ""}`,
              })),
            ]}
            onPick={(key) => {
              const unit = addable.find((one) => keyOf(one) === key);
              if (unit) return setEditing({ unit, values: {} });
              const mac = folders.find((one) => one.provider === key);
              if (mac && current())
                setEditing({ unit: workFolder(agent.name, mac), values: {}, folderFor: entry });
            }}
          />
        }
      >
        <BuiltFrom
          units={agent.units}
          agentName={agent.name}
          folder={setup?.held}
          nameOf={(id) => connections?.find((c) => c.connection === id)?.name}
          onChange={(applied, unit) => setEditing({ unit, values: applied.values, applied })}
          onRemove={(applied) => change("removeUnit", { instance: applied.instance })}
        />
      </Section>
      {editing && (
        <UnitWindow
          key={editing.applied?.instance ?? keyOf(editing.unit)}
          agentName={agent.name}
          unit={editing.unit}
          values={editing.values}
          target={target && { name: target.providerName, available: canSave() }}
          onClose={() => setEditing(undefined)}
          onSave={(values, secrets) => {
            if (!canSave()) return;
            const { applied, unit } = editing;
            setEditing(undefined);
            if (applied) rebuild(applied, unit, values, secrets);
            else change("addUnit", { unit: unitInput(unit, values, secrets) });
          }}
        />
      )}
      <Section title="Model">
        <ModelPicker {...(agent.status.state === "running" ? { agent: id } : {})} />
      </Section>
      <Section
        title="MCPs"
        action={
          <AddMenu
            label="Add an MCP"
            items={offered.map((c) => ({ id: c.connection, name: c.name }))}
            onPick={(connection, name) => {
              const as = slotFor(
                name,
                agent.mcp.map((m) => m.slot),
              );
              change("expose", { connection, ...(as ? { as } : {}) });
            }}
            more={{ words: "Connect a new MCP…", section: "mcps", onLeave }}
          />
        }
      >
        {agent.mcp.map((mcp) => (
          <McpRow
            key={mcp.slot}
            mcp={mcp}
            agentName={agent.name}
            unit={
              mcp.origin?.madeFor
                ? agent.units.find((u) => u.instance === mcp.instance)?.title
                : undefined
            }
            onRemove={() => change("unexpose", { slot: mcp.slot })}
          />
        ))}
        {agent.mcp.length === 0 && <Nothing>No MCPs</Nothing>}
      </Section>
      <Section
        title="Skills"
        action={
          <AddMenu
            label="Add a skill"
            items={spare.map((s) => ({ id: s.name, name: s.name }))}
            onPick={(skill) => change("expose", { skill })}
            more={{ words: "Add a new skill…", section: "skills", onLeave }}
          />
        }
      >
        {agent.skills.map((skill) => (
          <div
            key={skill.name}
            className="group/row flex h-10 items-center gap-3 border-t text-sm first:border-t-0"
          >
            <span className="shrink-0 font-medium">{skill.name}</span>
            <span className="min-w-0 flex-1 truncate text-[13px] text-muted-foreground">
              {skill.description}
            </span>
            {/* One a unit gave goes with that unit; one given to it apart from its units is taken
                off here, shown when the row is pointed at as Delete is on Settings' rows. */}
            {!skill.instance && (
              <Button
                variant="ghost"
                size="icon-xs"
                aria-label={`Remove ${skill.name} from ${agent.name}`}
                className="opacity-0 group-hover/row:opacity-100 focus-visible:opacity-100 [@media(hover:none)]:opacity-100"
                onClick={() => change("unexpose", { skill: skill.name })}
              >
                <XIcon />
              </Button>
            )}
          </div>
        ))}
        {agent.skills.length === 0 && <Nothing>No skills</Nothing>}
      </Section>
    </div>
  );
}

const keyOf = (unit: CatalogUnit) => `${unit.provider} ${unit.id}`;

/**
 * The stack it came from, as it was filled in: each unit with its questions and their answers,
 * and its "…" to change or remove it. One whose provider isn't offering it now can only be removed.
 * One that asks nothing has no answers to show and nothing to change: its own line says what it
 * is, and it can only be removed.
 */
function BuiltFrom({
  units,
  agentName,
  folder,
  nameOf,
  onChange,
  onRemove,
}: {
  units: Applied[];
  agentName: string;
  folder: FolderSetup["held"];
  nameOf(connection: string): string | undefined;
  onChange(applied: Applied, unit: CatalogUnit): void;
  onRemove(applied: Applied): void;
}) {
  const { catalog } = useBuilding();
  if (units.length === 0) return <Nothing>Just the base</Nothing>;
  return (
    <ol className="flex flex-col gap-1.5">
      {units.map((applied) => {
        const unit = catalog.units.find(
          (u) => u.provider === applied.provider && u.id === applied.unit,
        );
        const mac = folder?.instance === applied.instance ? folder : undefined;
        const line = mac
          ? mac.available
            ? permission(agentName, mac.name)
            : `${mac.name} · Unavailable`
          : unit?.form.length === 0 && unit.description;
        return (
          <li key={applied.instance} className="rounded-xl bg-card px-3 py-2.5 text-sm">
            <div className="flex items-center gap-2">
              <span className="min-w-0 flex-1 font-medium">{applied.title}</span>
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <Button variant="ghost" size="icon-xs" aria-label={`${applied.title} options`}>
                    <MoreHorizontalIcon />
                  </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end">
                  {/* The dialog opens once the menu has closed, so the keyboard goes to it. */}
                  {!mac && unit?.form.length !== 0 && (
                    <DropdownMenuItem
                      disabled={!unit}
                      onSelect={() => unit && setTimeout(() => onChange(applied, unit), 0)}
                    >
                      Change…
                    </DropdownMenuItem>
                  )}
                  <DropdownMenuItem onSelect={() => onRemove(applied)}>Remove</DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>
            </div>
            {line && <div className="truncate text-[13px] text-muted-foreground">{line}</div>}
            {answersOf(applied.values, unit?.form ?? [], nameOf).map((line) => (
              <div key={line.id} className="flex min-w-0 gap-1.5 text-[13px]">
                <span className="shrink-0 text-muted-foreground">{line.question}</span>
                <span className={`truncate ${line.path ? "font-mono text-xs leading-5" : ""}`}>
                  {line.answer}
                </span>
              </div>
            ))}
          </li>
        );
      })}
    </ol>
  );
}

/**
 * What can be added and, where there is one, last the way to one that isn't made yet: it is made
 * in Settings.
 */
function AddMenu({
  label,
  items,
  onPick,
  more,
}: {
  label: string;
  items: { id: string; name: string }[];
  onPick(id: string, name: string): void;
  more?: { words: string; section: SettingsSection; onLeave(): void };
}) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button variant="ghost" size="icon-xs" aria-label={label}>
          <PlusIcon />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="min-w-56">
        {items.map((item) => (
          <DropdownMenuItem key={item.id} onSelect={() => onPick(item.id, item.name)}>
            {item.name}
          </DropdownMenuItem>
        ))}
        {items.length === 0 && <DropdownMenuItem disabled>Nothing else to add</DropdownMenuItem>}
        {more && (
          <>
            <DropdownMenuSeparator />
            <DropdownMenuItem
              onSelect={() => {
                more.onLeave();
                openSettings(more.section);
              }}
            >
              {more.words}
            </DropdownMenuItem>
          </>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** A connection it has: its slot, where it is, and what it offers. */
function McpRow({
  mcp,
  agentName,
  unit,
  onRemove,
}: {
  mcp: Mcp;
  agentName: string;
  /** The unit that made it for this agent, if one did. */
  unit?: string | undefined;
  onRemove(): void;
}) {
  const { origin, status } = mcp;
  return (
    <Collapsible className="group/mcp border-t first:border-t-0">
      <div className="grid min-h-11 grid-cols-[minmax(0,0.8fr)_minmax(0,1.2fr)_24px] items-center gap-x-3 text-sm">
        <span className="flex min-w-0 items-center gap-2 font-medium">
          <span className="truncate">{mcp.slot}</span>
          {status.state === "down" && <TroubleDot />}
        </span>
        <span className="flex min-w-0 items-center gap-2 text-muted-foreground">
          {origin && <WhereIcon kind={origin.kind} />}
          {/* An address is said without its scheme. */}
          <span className="truncate font-mono text-xs">
            {unit ?? (origin?.kind === "url" ? shortUrl(origin.target) : origin?.target)}
          </span>
        </span>
        <CollapsibleTrigger asChild>
          <Button variant="ghost" size="icon-xs" aria-label={`${mcp.slot} tools`}>
            <ChevronRightIcon className="transition-transform group-data-[state=open]/mcp:rotate-90 motion-reduce:transition-none" />
          </Button>
        </CollapsibleTrigger>
      </div>
      {/* Down, it says why under its name. */}
      {status.state === "down" && status.detail && (
        <div className="-mt-1 pb-2.5 text-[13px] text-[var(--bad)]">{`${status.detail.charAt(0).toUpperCase()}${status.detail.slice(1)}`}</div>
      )}
      <CollapsibleContent>
        <div className="flex flex-wrap items-center gap-1.5 pb-3">
          {status.tools.map((tool) => (
            <code
              key={tool.name}
              className="rounded-md bg-[var(--raised)] px-1.5 py-0.5 font-mono text-xs text-muted-foreground"
            >
              {tool.name}
            </code>
          ))}
          <Button
            variant="ghost"
            size="xs"
            className="ml-auto text-muted-foreground"
            onClick={onRemove}
          >
            Remove from {agentName}
          </Button>
        </div>
      </CollapsibleContent>
    </Collapsible>
  );
}

/** The agent's model, as its provider says it: there only while the agent runs. */
function ModelPicker({ agent }: { agent?: string }) {
  const plan = usePlan(agent ? { agent } : undefined);
  const [changed, setChanged] = useState(0);
  const act = useAct();
  const models = useLoad(
    () =>
      agent
        ? api.call<{ models: { id: string; name: string }[]; current?: string }>(
            "agents",
            "models",
            { agent },
          )
        : Promise.resolve(undefined),
    [],
    [agent, changed],
  ).value;
  return (
    <>
      <Select
        disabled={!models || act.busy}
        value={models ? (models.current ?? DEFAULT) : DEFAULT}
        onValueChange={(model) =>
          act.run(
            () =>
              api.call("agents", "setModel", { agent, ...(model === DEFAULT ? {} : { model }) }),
            () => setChanged((was) => was + 1),
          )
        }
      >
        <SelectTrigger aria-label="Model" className="w-full">
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          <SelectItem value={DEFAULT}>Default</SelectItem>
          {models?.models.map((model) => (
            <SelectItem key={model.id} value={model.id}>
              {model.name}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
      {plan.state && plan.state !== "unsupported" && (
        <div className="mt-1 text-xs text-muted-foreground">ChatGPT Plan</div>
      )}
      {act.failed && (
        <p role="alert" className="mt-1 text-[13px] text-[var(--bad)]">
          {act.failed}
        </p>
      )}
    </>
  );
}
