// The stack being built in the Create window. It lasts as long as the window is open.
import type { creation } from "@agentorg/interfaces";
import { createContext, useContext, useEffect, useRef, useState } from "react";
import type { z } from "zod";
import { api, catalogVersion, useLoad } from "../data.ts";
import {
  answerBase,
  type Catalog,
  type CatalogBase,
  type CatalogUnit,
  currentOffer,
  type Draft,
  type DraftUnit,
  draftFrom,
  type Offer,
  refreshAgent,
  type StackProblem,
  type Template,
  toTemplate,
} from "./stack.ts";

const EMPTY: Catalog = { bases: [], units: [], templates: [], offers: [] };

/** The template Create opens on: the Assistant, where the catalog has one. */
const assistantOf = (catalog: Catalog) =>
  catalog.templates.find((t) => t.id === "assistant") ??
  catalog.templates.find((t) => t.title.toLowerCase() === "assistant");

type Creator = typeof creation.methods;
export function callCreation<M extends keyof Creator>(
  method: M,
  input: z.input<Creator[M]["input"]>,
) {
  return api.call<z.output<Creator[M]["output"]>>("creation", method, input);
}

function readCatalog(): Promise<Catalog> {
  return Promise.all([
    api.call<Pick<Catalog, "bases" | "units">>("agents", "units"),
    api.call<Pick<Catalog, "templates">>("agents", "templates"),
    callCreation("catalog", {}),
  ]).then(([units, templates, offers]) => ({ ...units, ...templates, offers: offers.bases }));
}

function useBuildingState() {
  // Saving a template raises no event: `version` reads them again.
  const [version, setVersion] = useState(0);
  // Apply the three replies together. An event supersedes even a computed, delayed reply.
  const read = useLoad(
    async () => {
      const stamp = catalogVersion();
      const catalog = await readCatalog();
      return { stamp, version, catalog };
    },
    ["catalog"],
    [version],
  );
  const [catalog, setCatalog] = useState(EMPTY);
  const current = () =>
    api.connection === "open" &&
    read.value?.stamp === catalogVersion() &&
    read.value.version === version &&
    read.value.catalog === catalog;
  const reread = () => setVersion((was) => was + 1);
  const [draft, setDraft] = useState<Draft>();
  const [open, setOpen] = useState(false);
  const keys = useRef(0);
  const nextKey = () => ++keys.current;
  /**
   * Opened, the window reads its units again, since what this machine can give changes with it (a
   * part switched off, a browser set up), and draws the stack once they are read: so no answer is
   * drawn as it was and then changed. Until then it has its templates, and no stack.
   */
  const fromOf = (one: { template?: Template | undefined; assistant: boolean }) =>
    one.assistant ? assistantOf(catalog) : one.template;
  const [opening, setOpening] = useState<{
    template?: Template | undefined;
    /** It starts from the Assistant, as the catalog read by then has it. */
    assistant: boolean;
    mode: Draft["mode"];
  }>();
  // biome-ignore lint/correctness/useExhaustiveDependencies: only an opening or a new read applies.
  useEffect(() => {
    const result = read.value;
    if (
      !read.error &&
      (!result || result.stamp !== catalogVersion() || result.version !== version)
    ) {
      return;
    }
    const next = result?.catalog ?? catalog;
    if (result) setCatalog(next);
    if (opening) {
      const from = opening.assistant ? assistantOf(next) : opening.template;
      setDraft(draftFrom(from, next, opening.mode, nextKey));
      setOpening(undefined);
    } else if (result && open) {
      setDraft((was) => was && refreshAgent(was, next));
    }
  }, [opening, read.value, read.error]);

  /** Any change makes what was found wrong with the stack out of date. */
  const change = (next: (was: Draft) => Partial<Draft>) =>
    setDraft((was) => (was ? { ...was, ...next(was), problems: [] } : was));
  const changeUnit = (key: number, next: (was: DraftUnit) => Partial<DraftUnit>) =>
    change((was) => ({ units: was.units.map((u) => (u.key === key ? { ...u, ...next(u) } : u)) }));

  /**
   * A template, or nothing, fills the window; or, with `assistant`, the Assistant where there is
   * one. Chosen in the open window, it keeps what was typed for an agent; opening the window starts
   * clean, whatever a closed one was left holding.
   */
  const start = (template?: Template, mode: Draft["mode"] = "agent", assistant = false) => {
    // Opening, or opened with its units still being read: the template chosen now is the one the
    // stack is drawn from when they are.
    if (!open || opening) {
      setDraft(undefined);
      setOpening({ template, assistant, mode });
      if (!open) reread();
      setOpen(true);
      return;
    }
    setDraft(draftFrom(fromOf({ template, assistant }), catalog, mode, nextKey, draft));
    setOpen(true);
  };

  return {
    catalog,
    /**
     * The template the window starts from, and what it makes: drawn or still being read, so the
     * window says which from the start.
     */
    choosing: opening
      ? { from: fromOf(opening), mode: opening.mode }
      : draft && { from: draft.from, mode: draft.mode },
    /** Whether the catalog has been read, or couldn't be. */
    catalogRead: { loaded: read.loaded, ...(read.error ? { error: read.error } : {}) },
    draft,
    open,
    /** The window opens to make an agent, from the Assistant where there is one. */
    show: () => start(undefined, "agent", true),
    current,
    hide() {
      setOpening(undefined);
      setOpen(false);
    },
    start: (template?: Template, mode?: Draft["mode"]) => start(template, mode),
    setText: (text: Partial<Pick<Draft, "name" | "purpose">>) => change(() => text),
    setBase: (base: CatalogBase) =>
      change((was) => refreshAgent({ ...was, base, answers: {} }, catalog)),
    setAnswer: (id: string, value: string) => change((was) => answerBase(was, id, value)),
    setExecutor: (offer: Offer) => change((was) => refreshAgent(was, catalog, offer)),
    /** On the end of the stack, or just above the unit that needs it. */
    addUnit(unit: CatalogUnit, before?: number) {
      const entry = {
        key: nextKey(),
        unit,
        id: unit.id,
        values: {},
        secrets: {},
      };
      change((was) => {
        const at = before === undefined ? -1 : was.units.findIndex((u) => u.key === before);
        if (at === -1) return { units: [...was.units, entry] };
        return { units: [...was.units.slice(0, at), entry, ...was.units.slice(at)] };
      });
    },
    removeUnit: (key: number) =>
      change((was) => ({ units: was.units.filter((u) => u.key !== key) })),
    setValue: (key: number, id: string, value: DraftUnit["values"][string]) =>
      changeUnit(key, (u) => ({ values: { ...u.values, [id]: value } })),
    setSecret: (key: number, id: string, value: string) =>
      changeUnit(key, (u) => ({ secrets: { ...u.secrets, [id]: value } })),
    saveTemplate: (title: string, description: string) =>
      api
        .call(
          "agents",
          "saveTemplate",
          toTemplate(
            draft as Draft,
            title,
            description,
            catalog.templates.map((t) => t.id),
          ),
        )
        .then(reread),
    removeTemplate: (id: string) => api.call("agents", "removeTemplate", { id }).then(reread),
    /** The displayed stack and exact offer must still be current after the submit-time read. */
    async refreshUnits() {
      if (!draft || !current()) return true;
      const latest = await readCatalog();
      if (!current()) return true;
      const fresh = refreshAgent(draft, latest);
      if (
        currentOffer(draft, latest) &&
        JSON.stringify(fresh.execution) === JSON.stringify(draft.execution) &&
        JSON.stringify(fresh.units) === JSON.stringify(draft.units)
      )
        return false;
      change(() => ({}));
      reread();
      return true;
    },
    setProblems: (problems: StackProblem[]) =>
      setDraft((was) => (was ? { ...was, problems } : was)),
  };
}

type Building = ReturnType<typeof useBuildingState>;
const Context = createContext<Building | null>(null);

export function BuildingProvider({ children }: { children: React.ReactNode }) {
  const state = useBuildingState();
  return <Context.Provider value={state}>{children}</Context.Provider>;
}

export const useBuilding = () => useContext(Context) as Building;
