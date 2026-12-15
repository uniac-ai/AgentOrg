import { defineInterface, event, method } from "@agentorg/sdk";
import { z } from "zod";

export const ProviderLoginState = z.enum([
  "signed_out",
  "pending",
  "signed_in",
  "ineligible",
  "failed",
]);

const Empty = z.strictObject({});
const Status = z.strictObject({ state: ProviderLoginState });

/** Only the person can request login. The provider owns the browser and completion. */
export const providerLogin = defineInterface({
  name: "provider.login",
  major: 1,
  kind: "rpc",
  methods: {
    status: method({ input: Empty, output: Status }),
    start: method({ input: Empty, output: Empty }),
    logout: method({ input: Empty, output: z.strictObject({ revoked: z.boolean() }) }),
  },
  events: { changed: event(Status) },
});
