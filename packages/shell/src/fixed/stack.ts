// A stack being built, worked out from the form descriptions alone: which fields show, what a unit
// will give, what's still to fill in, and what goes to management. Nothing here calls a unit.
import type { agents, creation } from "@agentorg/interfaces";
import type { z } from "zod";

type Out<M extends { output: z.ZodType }> = z.output<M["output"]>;
type Units = Out<typeof agents.methods.units>;

export type CatalogUnit = Units["units"][number];
export type CatalogBase = Units["bases"][number];
export type Offer = Out<typeof creation.methods.catalog>["bases"][number];
export type Template = Out<typeof agents.methods.templates>["templates"][number];
export type StackProblem = Out<typeof agents.methods.check>["problems"][number];
export type Field = CatalogUnit["form"][number];
type Gives = NonNullable<Field["adds"]>;
type Value = NonNullable<Field["default"]>;
export type Values = Record<string, Value>;
export type Secrets = Record<string, string>;

export interface Catalog {
  bases: CatalogBase[];
  offers: Offer[];
  units: CatalogUnit[];
  templates: Template[];
}

export interface DraftUnit {
  key: number;
  /** None when no connected provider offers it now: it can only be removed. */
  unit?: CatalogUnit;
  id: string;
  values: Values;
  secrets: Secrets;
}

export interface Draft {
  mode: "agent" | "template";
  from?: Template;
  /** Execution stays in the open agent draft. Neither a stack nor a template carries it. */
  execution?: { offer: Offer; label: string; pinned: boolean };
  savedAnswers?: ReadonlyMap<string, Draft["answers"]>;
  name: string;
  purpose: string;
  base?: CatalogBase;
  answers: Record<string, string>;
  units: DraftUnit[];
  problems: StackProblem[];
}

const blank = (value: Value | undefined) =>
  value === undefined || value === "" || (Array.isArray(value) && value.length === 0);

/** What a field holds now: what was filled in, or its default. */
export const fieldValue = (field: Field, values: Values): Value | undefined =>
  values[field.id] ?? field.default;

/** A field that isn't shown has no value. `depth` stops a form whose conditions go in a circle. */
export function isShown(field: Field, form: readonly Field[], values: Values, depth = 0): boolean {
  if (!field.visible) return true;
  const { field: id, in: wanted } = field.visible;
  const other = form.find((f) => f.id === id);
  if (!other || depth > form.length || !isShown(other, form, values, depth + 1)) return false;
  const value = fieldValue(other, values);
  const held = Array.isArray(value) ? value : [value];
  return held.some((v) => wanted.includes(v as Value));
}

/** What the unit will give with these values: what it always gives, and what its answers add. */
export function givesOf(unit: CatalogUnit, values: Values) {
  const slots = new Set<string>();
  const skills = new Set<string>();
  const named = (item: { name: string } | { field: string }) => {
    if ("name" in item) return item.name;
    const field = unit.form.find((f) => f.id === item.field);
    const value =
      field && isShown(field, unit.form, values) ? fieldValue(field, values) : undefined;
    return typeof value === "string" && value ? value : undefined;
  };
  const add = (gives: Gives) => {
    for (const slot of gives.slots) {
      const name = named(slot);
      if (name) slots.add(name);
    }
    for (const skill of gives.skills) {
      const name = named(skill);
      if (name) skills.add(name);
    }
  };
  add(unit.gives);
  for (const field of unit.form) {
    if (!isShown(field, unit.form, values)) continue;
    const value = fieldValue(field, values);
    if (field.adds && value === true) add(field.adds);
    const chosen = Array.isArray(value) ? value : [value];
    for (const option of field.options ?? [])
      if (option.adds && chosen.includes(option.value)) add(option.adds);
  }
  return { slots: [...slots], skills: [...skills] };
}

/** A required field that's shown and still empty. */
export function isUnfilled(field: Field, unit: DraftUnit): boolean {
  if (!field.required || !unit.unit || !isShown(field, unit.unit.form, unit.values)) return false;
  if (field.value === "secret") return !unit.secrets[field.id];
  return blank(fieldValue(field, unit.values));
}

/** The kinds this unit needs that nothing above it gives. */
export const missingNeeds = (unit: DraftUnit, above: readonly DraftUnit[]) =>
  (unit.unit?.needs ?? []).filter(
    (kind) => !above.some((u) => u.unit?.gives.results.includes(kind)),
  );

/** A field's greyed text. An agent's name fills it in; a template has no agent to name yet. */
export const placeholderOf = (field: Field, name: string | undefined) =>
  name ? field.placeholder?.replaceAll("{name}", name) : field.placeholder;

/**
 * What an agent or a template is called: what was typed, or for an agent the name it is offered,
 * which comes with the avatar chosen for it (`names.ts`). A template has to be named.
 */
export const nameOf = (draft: Draft, offered: string) =>
  draft.name.trim() || (draft.mode === "agent" ? offered : "");

/** A template or an agent can be finished: a name always, and for an agent everything required. */
export function isReady(draft: Draft, offered = ""): boolean {
  if (!nameOf(draft, offered)) return false;
  if (!draft.base || draft.units.some((u) => !u.unit)) return false;
  if (draft.mode === "template") return true;
  const answered = draft.base.asks.every((a) => a.optional || draft.answers[a.id]?.trim());
  return (
    answered &&
    draft.units.every(
      (u, i) =>
        !u.unit?.form.some((f) => isUnfilled(f, u)) &&
        missingNeeds(u, draft.units.slice(0, i)).length === 0,
    )
  );
}

/** Only what's shown and filled in goes; secrets go apart. */
function filled(unit: Pick<DraftUnit, "unit" | "values" | "secrets">) {
  const form = unit.unit?.form ?? [];
  const values: Values = {};
  const secrets: Secrets = {};
  for (const field of form) {
    if (!isShown(field, form, unit.values)) continue;
    if (field.value === "secret") {
      const secret = unit.secrets[field.id];
      if (secret) secrets[field.id] = secret;
    } else {
      const value = unit.values[field.id];
      if (value !== undefined && !blank(value)) values[field.id] = value;
    }
  }
  return { values, secrets };
}

/** One unit as management takes it, in a stack or added to a living agent. */
export function unitInput(unit: CatalogUnit, values: Values, secrets: Secrets = {}) {
  const filledIn = filled({ unit, values, secrets });
  return {
    provider: unit.provider,
    unit: unit.id,
    values: filledIn.values,
    ...(Object.keys(filledIn.secrets).length > 0 ? { secrets: filledIn.secrets } : {}),
  };
}

/** Whether every field a unit asks for that is shown has an answer. */
export const isComplete = (unit: CatalogUnit, values: Values, secrets: Secrets = {}) =>
  !unit.form.some((field) => isUnfilled(field, { key: 0, unit, id: unit.id, values, secrets }));

const given = (answers: Record<string, string>) =>
  Object.fromEntries(Object.entries(answers).filter(([, value]) => value.trim()));

/**
 * A unit's answers for fields its form doesn't have at all, such as a template's kept from a form
 * the unit no longer asks: sent as they are, so management refuses them in its own words, as it
 * does a direct call, and a stack isn't made from a question no longer asked.
 */
const unasked = (unit: CatalogUnit, values: Values): Values =>
  Object.fromEntries(
    Object.entries(values).filter(([id]) => !unit.form.some((field) => field.id === id)),
  );

/** The stack as management takes it. */
export function toStack(draft: Draft) {
  const base = draft.base as CatalogBase;
  const answers = given(draft.answers);
  return {
    base: {
      provider: base.provider,
      creatable: base.id,
      ...(Object.keys(answers).length > 0 ? { answers } : {}),
    },
    units: draft.units.map((u) => {
      const input = unitInput(u.unit as CatalogUnit, u.values, u.secrets);
      return { ...input, values: { ...unasked(u.unit as CatalogUnit, u.values), ...input.values } };
    }),
    ...(draft.from ? { template: draft.from.id } : {}),
  };
}

/** A stack from nothing, or a copy of a template's prefills: all of it can change. */
export function draftFrom(
  template: Template | undefined,
  catalog: Catalog,
  mode: Draft["mode"],
  nextKey: () => number,
  previous?: Draft,
): Draft {
  const base = template
    ? catalog.bases.find(
        (b) => b.providerName === template.base.provider && b.id === template.base.creatable,
      )
    : mode === "template"
      ? catalog.bases[0]
      : undefined;
  const draft: Draft = {
    mode,
    ...(template ? { from: template } : {}),
    name: mode === "template" && template ? `${template.title} copy` : "",
    purpose: mode === "template" ? (template?.description ?? "") : "",
    ...(base ? { base } : {}),
    answers: { ...template?.base.answers },
    units: (template?.units ?? []).map((u) => {
      const unit = catalog.units.find((c) => c.providerName === u.provider && c.id === u.unit);
      return {
        key: nextKey(),
        ...(unit ? { unit } : {}),
        id: u.unit,
        values: { ...u.values },
        secrets: {},
      };
    }),
    problems: [],
  };
  if (mode === "template") return draft;
  if (previous?.mode === "agent") {
    draft.name = previous.name;
    draft.purpose = previous.purpose;
    draft.execution = previous.execution;
    draft.savedAnswers = previous.savedAnswers;
  }
  return refreshAgent(draft, catalog);
}

const sameBase = (a: CatalogBase, b: CatalogBase) => a.provider === b.provider && a.id === b.id;

/** Distinct runtimes, including the one offered without a saved template. */
export function basesFor(draft: Draft, catalog: Catalog) {
  if (draft.mode === "template") return catalog.bases;
  const unique: CatalogBase[] = [];
  for (const offer of catalog.offers) {
    if (!unique.some((base) => sameBase(offer, base))) unique.push(offer);
  }
  return unique;
}

export function canPickBase(draft: Draft, catalog: Catalog) {
  if (draft.from) return false;
  const bases = basesFor(draft, catalog);
  return (
    bases.length > 1 ||
    (bases.length === 1 && (!draft.base || !sameBase(bases[0] as CatalogBase, draft.base)))
  );
}

/** Pick by identity. A name, a publication revision or the coordinator alone isn't an executor. */
export function offersFor(draft: Draft, catalog: Catalog): Offer[] {
  const base = draft.base;
  return base ? catalog.offers.filter((offer) => sameBase(offer, base)) : [];
}

export function currentOffer(draft: Draft, catalog: Catalog) {
  const selected = draft.execution?.offer;
  return (
    selected &&
    offersFor(draft, catalog).find(
      (offer) =>
        offer.choice.executor === selected.choice.executor &&
        offer.choice.revision === selected.choice.revision,
    )
  );
}

/** Keep literal names and the unavailable selection clear of generated labels. */
export function providerLabel(offer: Offer, options: Offer[], unavailable?: Draft["execution"]) {
  const peers = unavailable ? [...options, unavailable.offer] : options;
  const name = offer.executorName;
  const { executor } = offer.choice;
  const same = peers.filter((p) => p.executorName === name && p.choice.executor !== executor);
  if (!same.length && name !== unavailable?.label) return name;

  const taken = new Set(peers.map((p) => p.executorName));
  if (unavailable) taken.add(unavailable.label);
  for (let n = 4; n < executor.length; n++) {
    const suffix = executor.slice(-n);
    const label = `${name} · ${suffix}`;
    if (!taken.has(label) && !same.some((p) => p.choice.executor.endsWith(suffix))) return label;
  }
  // Even the full public id can be part of a supplied name.
  const full = `${name} · ${executor}`;
  let label = full;
  for (let n = 2; taken.has(label); n++) label = `${full} (${n})`;
  return label;
}

// Reattachment can change the revision. Only restore answers to the same questions.
const answerKey = (draft: Draft, offer: Offer) =>
  JSON.stringify([draft.from?.id, offer.provider, offer.id, offer.choice.executor, offer.asks]);

export function answerBase(draft: Draft, id: string, value: string): Draft {
  const answers = { ...draft.answers, [id]: value };
  const { execution } = draft;
  if (!execution) return { ...draft, answers };
  const savedAnswers = new Map(draft.savedAnswers);
  savedAnswers.set(answerKey(draft, execution.offer), answers);
  return { ...draft, answers, savedAnswers, execution: { ...execution, pinned: true } };
}

/** Apply one complete catalog to an open agent. Keep a lost explicit choice for display only. */
export function refreshAgent(draft: Draft, catalog: Catalog, pick?: Offer): Draft {
  if (draft.mode !== "agent") return draft;
  const template = draft.from;
  const base =
    draft.base ??
    (template
      ? catalog.offers.find(
          (o) => o.providerName === template.base.provider && o.id === template.base.creatable,
        )
      : (catalog.offers.find((o) => o.id === "assistant") ?? catalog.offers[0]));
  const options = base ? offersFor({ ...draft, base }, catalog) : [];
  const held = draft.execution;
  const pinned = !!pick || !!held?.pinned;
  const matched = options.find((o) => o.choice.executor === (pick ?? held?.offer)?.choice.executor);
  const offer = matched ?? (pinned ? undefined : options[0]);
  const execution = offer
    ? { offer, pinned, label: providerLabel(offer, options) }
    : pinned
      ? held
      : undefined;
  const units = draft.units.map((entry, i) => {
    const original = template?.units[i];
    const unit = catalog.units.find(
      (u) =>
        u.id === entry.id &&
        (original ? u.providerName === original.provider : u.provider === entry.unit?.provider),
    );
    return { ...entry, unit };
  });
  return {
    ...draft,
    units,
    execution,
    base: offer ?? base,
    answers: offer
      ? (draft.savedAnswers?.get(answerKey(draft, offer)) ?? { ...template?.base.answers })
      : draft.answers,
  };
}

const slugOf = (title: string, taken: readonly string[]) => {
  const slug =
    title
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^[^a-z]+/, "")
      .slice(0, 56)
      .replace(/-+$/, "") || "template";
  let id = slug;
  for (let n = 2; taken.includes(id); n++) id = `${slug}-${n}`;
  return id;
};

/** A template as management keeps it: providers by name, and no secret. */
export function toTemplate(
  draft: Draft,
  title: string,
  description: string,
  taken: readonly string[],
): Template {
  const base = draft.base as CatalogBase;
  const answers = given(draft.answers);
  return {
    id: slugOf(title, taken),
    title,
    description,
    ...(draft.from ? { from: draft.from.id } : {}),
    base: {
      provider: base.providerName,
      creatable: base.id,
      ...(Object.keys(answers).length > 0 ? { answers } : {}),
    },
    units: draft.units.map((u) => {
      const { values } = filled(u);
      return {
        provider: (u.unit as CatalogUnit).providerName,
        unit: u.id,
        ...(Object.keys(values).length > 0 ? { values } : {}),
      };
    }),
  };
}

/** One of a unit's answers, with the question it answers. */
export interface Answer {
  id: string;
  question: string;
  answer: string;
  /** A folder, written as a path is. */
  path?: true;
}

/**
 * A unit's answers in words, each with its question: a choice's title, a toggle's on or off, a
 * number with its unit, a folder, a connection by its name. A secret is never read back.
 */
export function answersOf(
  values: Values,
  form: readonly Field[],
  nameOf: (connection: string) => string | undefined = () => undefined,
): Answer[] {
  return form.flatMap((field) => {
    if (field.value === "secret" || !isShown(field, form, values)) return [];
    const value = fieldValue(field, values);
    if (blank(value)) return [];
    const titled = (v: string) =>
      (field.type === "connection" ? nameOf(v) : undefined) ??
      field.options?.find((o) => o.value === v)?.title ??
      v;
    const answer =
      typeof value === "boolean"
        ? value
          ? "On"
          : "Off"
        : typeof value === "number"
          ? `${value}${field.unit ? ` ${field.unit}` : ""}`
          : Array.isArray(value)
            ? value.map(titled).join(", ")
            : titled(value as string);
    return [
      {
        id: field.id,
        question: field.title,
        answer,
        ...(field.type === "directory" ? { path: true as const } : {}),
      },
    ];
  });
}
