/**
 * The skills exposed to the agent, as what is mounted on it gives them: each named in what it is
 * told, with what each that has an `ALWAYS.md` always says, which comes with them. The function
 * that reads a skill's files is management's, in the tools it exposes to the agent at `settings`,
 * and connections offers it. What doesn't fit beside the agent's own words is left out.
 */
import { SkillEntry } from "@agentorg/interfaces";
import type { Part } from "@agentorg/looper";
import type { Context } from "cordis";
import { z } from "zod";
import { type LeftOut, MAX_INSTRUCTIONS, WORDS } from "../shapes.js";
import type { Capability } from "../substrate.js";

/** Where the skills go among what a request is told: after the agent's own words. */
export const SKILLS_ORDER = -30;
/** Each skill, with what it always says (its `ALWAYS.md`) when it has that. */
const Skills = z.array(SkillEntry.extend({ always: z.string().optional() })).catch([]);

/**
 * What the skills exposed to this agent add to a request: each named in its instructions. A skill's
 * text is read only when the model asks for it, with the one tool management exposes to the agent
 * at `settings`, but for its `ALWAYS.md`, which comes with the list of what is mounted on the agent
 * and every request is told while the skill is exposed (see the README).
 */
/** Where management exposes the `tools@1` whose one tool reads a skill's files. */
const SLOT = "settings";
/** The file of a skill whose words the agent is told in every request while it has the skill. */
export const ALWAYS = "ALWAYS.md";
/** The most characters of a skill's `ALWAYS.md` told: what close products keep of a tool's own words. */
export const ALWAYS_MAX = 2_000;

/**
 * What each skill exposed to the agent always says, in their order, each as a part: its
 * `ALWAYS.md`, as management gives it with the skill. A skill with none gives no part.
 */
export function alwaysOf(skills: { name: string; always?: string }[]): Part[] {
  return skills.flatMap(({ name, always }) => {
    const text = always?.trim();
    return text ? [{ owner: `${name}/${ALWAYS}`, text, max: ALWAYS_MAX }] : [];
  });
}

const HEADING = `## Skills
A skill is written instructions for a kind of task. When one fits what you're asked, read it with settings__skill and follow it before you start. Pass path to read a file its SKILL.md refers to.`;

/**
 * What the agent is told, as the looper's parts in order: its own instructions, cut to
 * `MAX_INSTRUCTIONS`, what its skills always tell it (`always`, from `alwaysOf`), then the skills'
 * names, one a line, as many of each as fit within `MAX_INSTRUCTIONS` in that order; any that
 * don't fit are reported.
 */
export function instructionsWith(
  instructions: string,
  skills: z.output<typeof SkillEntry>[],
  always: Part[] = [],
): { parts: Part[]; leftOut: LeftOut[] } {
  const leftOut: LeftOut[] = [];
  const own: Part = { owner: "agent", text: instructions, max: MAX_INSTRUCTIONS };
  if (skills.length === 0) return { parts: [own], leftOut };
  // Each fits beside the agent's own words and those before it, a blank line between each.
  let used = instructions.length;
  const kept: Part[] = [];
  for (const part of always) {
    const size = 2 + Math.min(part.text.length, part.max ?? part.text.length);
    if (used + size > MAX_INSTRUCTIONS)
      leftOut.push({ slot: SLOT, tool: part.owner, reason: "limit" });
    else {
      kept.push(part);
      used += size;
    }
  }
  let text = HEADING;
  let named = 0;
  for (const { name, description } of skills) {
    const line = `\n- ${name}: ${description}`;
    if (used + 2 + text.length + line.length > MAX_INSTRUCTIONS)
      leftOut.push({ slot: SLOT, tool: name, reason: "limit" });
    else {
      text += line;
      named++;
    }
  }
  return named === 0
    ? { parts: [own, ...kept], leftOut }
    : { parts: [own, ...kept, { owner: "skills", text }], leftOut };
}

/** The `skills` capability, mounted with `{ skills }`. */
export const skills = (): Capability<{ skills?: unknown } | undefined> => ({
  name: "skills",
  title: "Skills",
  inject: ["context"],
  apply(ctx: Context, args) {
    const exposed = Skills.parse(args?.skills);
    if (exposed.length === 0) return;
    const always = alwaysOf(exposed);
    ctx.context.pass(
      (request) => {
        const words = request.instructions.find((part) => part.owner === WORDS)?.text ?? "";
        const { parts, leftOut } = instructionsWith(words, exposed, always);
        request.instructions.push(...parts.slice(1));
        request.leftOut.push(...leftOut);
      },
      { order: SKILLS_ORDER },
    );
  },
});
