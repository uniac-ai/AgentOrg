/**
 * Management's skill tool, as `skillTools` lists it to each agent at `settings`: its one tool,
 * `skill`, what it was asked, and a skill's file fitted to a call's output.
 */
import { SkillName, SkillPath } from "@agentorg/interfaces";
import { Refused } from "@agentorg/sdk";
import { z } from "zod";
import { SKILLS_SLOT } from "./records.js";

/** The one tool `skillTools` lists, as an agent's model is offered it. */
export const SKILL_TOOL = {
  name: "skill",
  description: "Read a skill: its SKILL.md, or with path a file in its folder.",
  inputSchema: {
    type: "object",
    properties: {
      name: { type: "string", description: "The skill's name, as your instructions list it." },
      path: { type: "string", description: "A file in the skill's folder, relative to it." },
    },
    required: ["name"],
    additionalProperties: false,
  },
};
/** Its arguments: the skill's name, and the file in its folder if not `SKILL.md`. */
const SkillAsked = z.object({ name: SkillName, path: SkillPath.optional() });
/** What `skill` was asked, or refused `invalid` as the slot's own check refuses it. */
export function skillAsked(input: unknown) {
  const read = SkillAsked.safeParse(input);
  if (read.success) return read.data;
  const issue = read.error.issues[0];
  throw new Refused(
    "invalid",
    `${SKILLS_SLOT}.${SKILL_TOOL.name} input: ${issue ? `${issue.path.map(String).join(".") || "value"} ${issue.message}` : "invalid"}`,
  );
}
/** The most a `tools@1` call's output carries. */
const OUTPUT_MAX = 200_000;
/**
 * A skill's file as a call's output: one too long keeps its start and its end, which are what an
 * agent's model is shown of a long output, and says how much was cut between them.
 */
export function fitted(text: string) {
  if (text.length <= OUTPUT_MAX) return text;
  const half = (OUTPUT_MAX - 64) / 2;
  const head = text.slice(0, half).replace(/[\uD800-\uDBFF]$/, "");
  const tail = text.slice(-half).replace(/^[\uDC00-\uDFFF]/, "");
  return `${head}\n… [${text.length - head.length - tail.length} characters cut] …\n${tail}`;
}
