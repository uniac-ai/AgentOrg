// The Create draft, independent of the browser and Gateway.
import assert from "node:assert/strict";
import test from "node:test";
import * as stack from "../src/fixed/stack.ts";

const base = {
  provider: "maker",
  providerName: "Coordinator",
  id: "assistant",
  title: "Assistant",
  description: "",
  instructions: "",
  asks: [{ id: "style", title: "Style", optional: true as const }],
};
const willow = { ...base, executorName: "Willow", choice: { executor: "one", revision: "r1" } };
const cedar = { ...base, executorName: "Cedar", choice: { executor: "two", revision: "r2" } };
const catalog = (...offers: stack.Offer[]): stack.Catalog => ({
  bases: offers.length ? [base] : [],
  offers,
  templates: [],
  units: [],
});
const draft = (...offers: stack.Offer[]) => ({
  ...stack.draftFrom(undefined, catalog(...offers), "agent", () => 1),
  name: "Skylark",
  purpose: "Morning brief",
});

test("an open draft takes a late default once, keeps it across reordering and follows loss", () => {
  const initial = draft();
  assert.equal(initial.base, undefined);
  const first = stack.refreshAgent(initial, catalog(cedar));
  assert.deepEqual(first.execution?.offer.choice, cedar.choice);
  const ordered = stack.refreshAgent(first, catalog(willow, cedar));
  assert.equal(ordered.execution?.offer.executorName, "Cedar");
  const remaining = stack.refreshAgent(ordered, catalog(willow));
  assert.equal(remaining.execution?.offer.executorName, "Willow");
  assert.equal(remaining.name, initial.name);
  assert.equal(remaining.purpose, initial.purpose);
});

test("Empty without templates prefers an available Assistant even when listed second", () => {
  const writer = { ...willow, id: "writer", title: "Writer" };
  const available = { ...catalog(writer, willow), bases: [writer, base] };
  const initial = stack.draftFrom(undefined, available, "agent", () => 1);
  assert.equal(initial.from, undefined);
  assert.equal(stack.currentOffer(initial, available)?.id, "assistant");
  const late = stack.refreshAgent(draft(), available);
  assert.equal(stack.currentOffer(late, available)?.id, "assistant");
  const manual = stack.refreshAgent({ ...late, base: writer }, available);
  assert.equal(stack.currentOffer(manual, available)?.id, "writer");
  assert.equal(stack.toStack(manual).template, undefined);
});

test("a deliberate choice never reroutes and only accepts a current publication", () => {
  const both = catalog(willow, cedar);
  const selected = stack.refreshAgent(draft(willow, cedar), both, cedar);
  const lost = stack.refreshAgent(selected, catalog(willow));
  assert.equal(lost.execution?.offer.executorName, "Cedar");
  assert.equal(stack.currentOffer(lost, catalog(willow)), undefined);
  const newer = { ...cedar, choice: { ...cedar.choice, revision: "r3" } };
  assert.equal(stack.currentOffer(lost, catalog(newer)), undefined);
  const back = stack.refreshAgent(lost, catalog(newer));
  assert.deepEqual(stack.currentOffer(back, catalog(newer))?.choice, newer.choice);
  assert.deepEqual(stack.toStack(back).base, { provider: "maker", creatable: "assistant" });
});

test("answers pin the default and follow only the same executor, base and questions", () => {
  const both = catalog(willow, cedar);
  const typed = stack.answerBase(draft(willow, cedar), "style", "Brief");
  const absent = stack.refreshAgent(typed, catalog(cedar));
  assert.equal(stack.currentOffer(absent, catalog(cedar)), undefined);
  assert.equal(absent.answers.style, "Brief");
  const other = stack.refreshAgent(absent, both, cedar);
  assert.deepEqual(other.answers, {});
  const edited = stack.answerBase(other, "style", "Detailed");
  const back = stack.refreshAgent(edited, both, willow);
  assert.equal(back.answers.style, "Brief");
  const changed = { ...willow, asks: [{ id: "style", title: "Another question" }] };
  const fresh = stack.refreshAgent(back, catalog(changed));
  assert.deepEqual(fresh.answers, {});
  assert.equal(stack.refreshAgent(fresh, both, cedar).answers.style, "Detailed");
  const portable = stack.toTemplate(back, "Brief", "", []);
  assert.deepEqual(portable.base, {
    provider: "Coordinator",
    creatable: "assistant",
    answers: { style: "Brief" },
  });
});

test("late template bases and missing units resolve only by their declared owner and id", () => {
  const template = {
    id: "from",
    title: "Brief",
    description: "",
    base: { provider: "Coordinator", creatable: "assistant" },
    units: [{ provider: "Tools", unit: "notes" }],
  };
  const held = stack.draftFrom(template, catalog(), "agent", () => 7);
  const unrelated = stack.refreshAgent(
    held,
    catalog({ ...cedar, providerName: "Other", provider: "other" }),
  );
  assert.equal(stack.currentOffer(unrelated, catalog(cedar)), undefined);
  const unit = {
    provider: "notes",
    providerName: "Tools",
    id: "notes",
    title: "Notes",
    description: "",
    form: [],
    gives: { slots: [], skills: [], results: [] },
    needs: [],
  };
  const now = { ...catalog(willow), units: [unit] };
  const ready = stack.refreshAgent(held, now);
  assert.deepEqual(stack.currentOffer(ready, now)?.choice, willow.choice);
  assert.equal(ready.units[0]?.key, 7);
  assert.equal(ready.units[0]?.unit?.provider, "notes");
  assert.equal(stack.refreshAgent(ready, catalog(willow)).units[0]?.unit, undefined);
});

test("only duplicate names get public suffixes, extended through collisions", () => {
  const a = { ...willow, executorName: "Pine", choice: { executor: "east12a7c", revision: "r1" } };
  const b = { ...cedar, executorName: "Pine", choice: { executor: "west32a7c", revision: "r2" } };
  assert.equal(stack.providerLabel(willow, [willow, cedar]), "Willow");
  assert.equal(stack.providerLabel(a, [a, b]), "Pine · 12a7c");
  assert.equal(stack.providerLabel(b, [b, a]), "Pine · 32a7c");
});

test("a literal provider name reserves even a full suffix, in any catalog order", () => {
  const named = (executor: string, executorName = "Pine") => ({
    ...willow,
    executorName,
    choice: { executor, revision: "r1" },
  });
  const a = named("ab1234");
  const b = named("xyz1234");
  const literals = [
    named("one", "Pine · b1234"),
    named("two", "Pine · ab1234"),
    named("three", "Pine · ab1234 (2)"),
    named("four", "Pine · z1234"),
  ];
  const offers = [a, b, ...literals];
  for (const peers of [offers, [...offers].reverse()]) {
    assert.deepEqual(
      offers.map((offer) => stack.providerLabel(offer, peers)),
      ["Pine · ab1234 (3)", "Pine · yz1234", ...literals.map((offer) => offer.executorName)],
    );
  }
});
