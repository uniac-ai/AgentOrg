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
// Keep UUIDv4 validation in the wire pattern without requiring a Hub format plugin.
const Attempt = z.strictObject({ attempt: z.string().regex(z.regexes.uuid4) });
const Status = z.discriminatedUnion("state", [
  Attempt.extend({ state: z.literal("pending") }),
  z.strictObject({ state: ProviderLoginState.exclude(["pending"]) }),
]);

/** Only the person can request login. The provider owns the browser and completion. */
export const providerLogin = defineInterface({
  name: "provider.login",
  major: 1,
  kind: "rpc",
  methods: {
    status: method({ input: Empty, output: Status }),
    start: method({ input: Empty, output: Attempt }),
    cancel: method({ input: Attempt, output: Empty }),
    logout: method({ input: Empty, output: z.strictObject({ revoked: z.boolean() }) }),
  },
  events: { changed: event(z.strictObject({ state: ProviderLoginState })) },
});
