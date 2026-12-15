import { defineInterface, method } from "@agentorg/sdk";
import { z } from "zod";
import { ExecutionChoice } from "../provider/execution.js";
import { ActorName, agents, Stack } from "./manager.js";

/** The base names the coordinator that makes the agent. The choice pins where it runs. */
const Offer = agents.methods.units.output.shape.bases.element.extend({
  executorName: ActorName,
  choice: ExecutionChoice,
});

/** The person's explicit choice travels alongside the stack or portable template. */
export const creation = defineInterface({
  name: "creation",
  major: 1,
  kind: "rpc",
  methods: {
    catalog: method({
      input: z.strictObject({}),
      output: z.object({ bases: z.array(Offer) }),
    }),
    check: method({
      input: z.strictObject({ choice: ExecutionChoice, stack: Stack }),
      output: agents.methods.check.output,
    }),
    create: method({
      input: z.strictObject({ choice: ExecutionChoice, request: agents.methods.create.input }),
      output: agents.methods.create.output,
    }),
  },
});
