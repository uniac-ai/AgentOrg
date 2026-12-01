/**
 * The one place a unit's form is read: what its fields come to once filled in, what the unit will
 * then give, and the JSON Schema an agent fills. A form is data; nothing here calls the unit.
 */
import type { Field, FieldValues, Form, Problem, Unit } from "@agentorg/interfaces";
import type { z } from "zod";

type TheField = z.infer<typeof Field>;
type TheForm = z.infer<typeof Form>;
type Values = z.infer<typeof FieldValues>;
type TheProblem = z.infer<typeof Problem>;
type TheUnit = z.infer<typeof Unit>;
type Value = Values[string];

const fits = (field: TheField, value: Value) =>
  field.value === "strings"
    ? Array.isArray(value)
    : typeof value === (field.value === "secret" ? "string" : field.value);

/** What is wrong with a form as written: a unit that has one is refused, whatever is filled in. */
export function formProblems(form: TheForm): string[] {
  const problems: string[] = [];
  const ids = new Set<string>();
  for (const field of form) {
    if (ids.has(field.id)) problems.push(`${field.id} is in the form twice.`);
    ids.add(field.id);
    if (field.value === "secret" && field.default !== undefined)
      problems.push(`${field.id} is a secret, which has no default.`);
    else if (field.default !== undefined && !fits(field, field.default))
      problems.push(`${field.id}'s default isn't a ${field.value}.`);
    if (field.min !== undefined && field.max !== undefined && field.min > field.max)
      problems.push(`${field.id}'s min is above its max.`);
  }
  for (const field of form)
    if (field.visible && !ids.has(field.visible.field))
      problems.push(`${field.id} depends on ${field.visible.field}, which isn't in the form.`);
  return problems;
}

/**
 * What is wrong with what a unit says it gives the person's side, as written: surfaces or views
 * with no capability to belong to, or a view whose data is not one of the three a view has (an
 * operation at a slot, a surface, or neither).
 */
export function givesProblems(unit: TheUnit): string[] {
  const problems: string[] = [];
  const all = [
    unit.gives,
    ...unit.form.flatMap((field) => [
      ...(field.adds ? [field.adds] : []),
      ...(field.options ?? []).flatMap((option) => (option.adds ? [option.adds] : [])),
    ]),
  ];
  const views = all.flatMap((gives) => gives.views ?? []);
  if (!unit.capability && (views.length > 0 || all.some((gives) => gives.surfaces?.length)))
    problems.push(`${unit.title} gives surfaces or views and builds no capability to hold them.`);
  for (const view of views) {
    const named = `${unit.title}'s view "${view.id}"`;
    if (view.operation && view.surface)
      problems.push(`${named} has an operation and a surface: a view shows one or the other.`);
    if (Boolean(view.operation) !== Boolean(view.slot))
      problems.push(`${named} needs an operation and the slot it is at, both or neither.`);
    if (view.rows && !view.operation)
      problems.push(`${named} picks rows of an answer and has no operation to answer.`);
  }
  return problems;
}

/** The most surfaces and views one capability holds: what an agent's record of it takes. */
const SURFACES_MAX = 16;
const VIEWS_MAX = 32;

/**
 * What is wrong with the capability a unit builds with these answers: a view that shows a
 * surface, or is at a slot, the unit doesn't give with them, or more than a capability holds.
 * A description can be within its bounds and an answer's additions take it past them.
 */
export function heldProblems(unit: TheUnit, worked: Worked): string[] {
  const problems: string[] = [];
  if (worked.surfaces.length > SURFACES_MAX)
    problems.push(`${unit.title} gives more than ${SURFACES_MAX} surfaces.`);
  if (worked.views.length > VIEWS_MAX)
    problems.push(`${unit.title} gives more than ${VIEWS_MAX} views.`);
  for (const view of worked.views) {
    const named = `${unit.title}'s view "${view.id}"`;
    if (view.surface && !worked.surfaces.some((one) => one.surface === view.surface))
      problems.push(`${named} shows a surface it doesn't give: ${view.surface}.`);
    if (view.slot && !worked.slots.includes(view.slot))
      problems.push(`${named} is at a slot it doesn't give: ${view.slot}.`);
  }
  return problems;
}

/**
 * The fields never shown, whatever is filled in: each whose `visible` leads, however far round, back
 * to a field already passed. `shownFields` shows none of them. One that leads to a field the form
 * doesn't have isn't counted: a form cut to what an agent may fill leaves out fields it may not.
 */
function neverShown(form: TheForm): Set<string> {
  const byId = new Map(form.map((field) => [field.id, field]));
  const never = new Set<string>();
  for (const field of form) {
    const passed = new Set<string>();
    let at: TheField | undefined = field;
    while (at?.visible && !passed.has(at.id)) {
      passed.add(at.id);
      at = byId.get(at.visible.field);
    }
    if (at && passed.has(at.id)) never.add(field.id);
  }
  return never;
}

/** Which fields are shown, given what was filled in and the defaults. */
function shownFields(form: TheForm, values: Values): Set<string> {
  const byId = new Map(form.map((field) => [field.id, field]));
  const never = neverShown(form);
  const seen = new Map<string, boolean>();
  const shown = (id: string): boolean => {
    const known = seen.get(id);
    if (known !== undefined) return known;
    if (never.has(id)) return false;
    seen.set(id, false);
    const field = byId.get(id) as TheField;
    const { visible } = field;
    let answer = true;
    if (visible) {
      const other = byId.get(visible.field);
      const value = other && shown(other.id) ? (values[other.id] ?? other.default) : undefined;
      answer =
        value !== undefined &&
        (Array.isArray(value)
          ? value.some((one) => visible.in.includes(one))
          : visible.in.some((one) => one === value));
    }
    seen.set(id, answer);
    return answer;
  };
  return new Set(form.filter((field) => shown(field.id)).map((field) => field.id));
}

/**
 * What the unit's logic will read: `values` checked against the form, defaults applied, and a
 * field that isn't shown dropped. Problems name the field. A value for a secret field is one.
 */
export function settle(
  form: TheForm,
  values: Values,
  secrets: string[],
): { values: Values; secrets: string[]; problems: TheProblem[] } {
  const problems: TheProblem[] = [];
  // An empty answer is no answer: a default applies, and a required field isn't filled in.
  values = Object.fromEntries(Object.entries(values).filter(([, value]) => value !== ""));
  const shown = shownFields(form, values);
  const settled: Values = {};
  const kept: string[] = [];
  for (const id of Object.keys(values))
    if (!form.some((field) => field.id === id))
      problems.push({ field: id, message: `This unit has no field ${id}.` });
  for (const name of secrets)
    if (!form.some((field) => field.id === name && field.value === "secret"))
      problems.push({ message: `${name} isn't a secret of this unit.` });
  for (const field of form) {
    if (field.value === "secret") {
      if (values[field.id] !== undefined)
        problems.push({
          field: field.id,
          message: `${field.title} is a secret: it isn't a value.`,
        });
      if (!shown.has(field.id)) continue;
      if (secrets.includes(field.id)) kept.push(field.id);
      else if (field.required)
        problems.push({ field: field.id, message: `${field.title} must be given.` });
      continue;
    }
    if (!shown.has(field.id)) continue;
    const value = values[field.id] ?? field.default;
    if (value === undefined) {
      if (field.required)
        problems.push({ field: field.id, message: `${field.title} must be filled in.` });
      continue;
    }
    if (!fits(field, value)) {
      problems.push({ field: field.id, message: `${field.title} must be a ${field.value}.` });
      continue;
    }
    if (field.options) {
      const offered = new Set(field.options.map((option) => option.value));
      if (![value].flat().every((one) => offered.has(String(one))))
        problems.push({ field: field.id, message: `${field.title} isn't one of its options.` });
      // One its provider can't give now is refused with the provider's reason.
      else
        for (const option of field.options)
          if (option.unavailable && [value].flat().some((one) => String(one) === option.value))
            problems.push({ field: field.id, message: `${field.title}: ${option.unavailable}` });
    }
    if (
      typeof value === "number" &&
      ((field.min !== undefined && value < field.min) ||
        (field.max !== undefined && value > field.max))
    )
      problems.push({ field: field.id, message: `${field.title} is out of range.` });
    settled[field.id] = value;
  }
  return { values: settled, secrets: kept, problems };
}

type Gives = TheUnit["gives"];
export interface Worked {
  slots: string[];
  /** Each with its files, or none for a skill the unit names by a field. */
  skills: { name: string; files?: string[] }[];
  /** For the person's side, in the order given: what it always gives, then what answers add. */
  surfaces: NonNullable<Gives["surfaces"]>;
  views: NonNullable<Gives["views"]>;
}

/** What a unit gives for these settled values: what it always gives, and what its answers add. */
export function workedOut(unit: TheUnit, values: Values): Worked {
  const adds: Pick<Gives, "slots" | "skills" | "surfaces" | "views">[] = [unit.gives];
  for (const field of unit.form) {
    const value = values[field.id];
    if (value === undefined) continue;
    if (value === true && field.adds) adds.push(field.adds);
    for (const option of field.options ?? [])
      if (option.adds && [value].flat().map(String).includes(option.value)) adds.push(option.adds);
  }
  const nameOf = (from: { field: string }) => {
    const value = values[from.field];
    return typeof value === "string" ? value : undefined;
  };
  const slots = new Set<string>();
  const skills = new Map<string, Worked["skills"][number]>();
  for (const add of adds) {
    for (const slot of add.slots) {
      const name = "name" in slot ? slot.name : nameOf(slot);
      if (name) slots.add(name);
    }
    for (const skill of add.skills) {
      if ("name" in skill) skills.set(skill.name, skill);
      else {
        const name = nameOf(skill);
        if (name) skills.set(name, { name });
      }
    }
  }
  // One of each id: what is given first stands, as for a slot.
  const once = <T>(all: T[], id: (one: T) => string) =>
    all.filter((one, at) => all.findIndex((other) => id(other) === id(one)) === at);
  return {
    slots: [...slots],
    skills: [...skills.values()],
    surfaces: once(
      adds.flatMap((add) => add.surfaces ?? []),
      (one) => one.surface,
    ),
    views: once(
      adds.flatMap((add) => add.views ?? []),
      (one) => one.id,
    ),
  };
}

/**
 * The JSON Schema of a form, for an agent to fill: flat strings, numbers, booleans and enums, as
 * MCP's elicitation allows. A secret is left out: an agent can never supply one. So is a field
 * never shown, whose value would be dropped. A field that shows only after a choice is optional and
 * says so.
 */
export function schemaOf(form: TheForm): Record<string, unknown> {
  const properties: Record<string, unknown> = {};
  const required: string[] = [];
  const never = neverShown(form);
  for (const field of form) {
    if (field.value === "secret" || never.has(field.id)) continue;
    const type = { string: "string", number: "number", boolean: "boolean", strings: "array" }[
      field.value
    ];
    const notes = [
      field.description,
      ...(field.options ?? []).map((option) =>
        option.description ? `${option.value}: ${option.description}` : undefined,
      ),
      ...(field.options ?? []).map((option) =>
        option.unavailable
          ? `${option.value} can't be chosen now: ${option.unavailable}`
          : undefined,
      ),
      field.visible
        ? `Only when ${field.visible.field} is ${field.visible.in.join(" or ")}.`
        : undefined,
    ].filter(Boolean);
    const allowed = field.options?.map((option) => option.value);
    properties[field.id] = {
      type,
      title: field.title,
      ...(notes.length ? { description: notes.join(" ") } : {}),
      ...(field.value === "strings"
        ? { items: { type: "string", ...(allowed ? { enum: allowed } : {}) } }
        : allowed
          ? { enum: allowed }
          : {}),
      ...(field.min === undefined ? {} : { minimum: field.min }),
      ...(field.max === undefined ? {} : { maximum: field.max }),
      ...(field.default === undefined ? {} : { default: field.default }),
    };
    if (field.required && !field.visible && field.default === undefined) required.push(field.id);
  }
  return { type: "object", properties, required };
}

/** The JSON Schema of a form's secrets. A field of type `environment` takes secrets by any name. */
export function secretsSchemaOf(form: TheForm): Record<string, unknown> {
  const secrets = form.filter((field) => field.value === "secret");
  if (secrets.some((field) => field.type === "environment"))
    return { type: "object", additionalProperties: { type: "string" } };
  return {
    type: "object",
    properties: Object.fromEntries(
      secrets.map((field) => [field.id, { type: "string", title: field.title }]),
    ),
  };
}

/** A unit that makes one connection and nothing else, by the field that names it, is a kind. */
export const slotFieldOf = ({ needs, gives, form }: TheUnit) => {
  const [slot] = gives.slots;
  return slot &&
    "field" in slot &&
    gives.slots.length === 1 &&
    !needs.length &&
    !gives.skills.length &&
    !gives.results.length &&
    !form.some((field) => field.adds || field.options?.some((option) => option.adds))
    ? slot.field
    : undefined;
};
