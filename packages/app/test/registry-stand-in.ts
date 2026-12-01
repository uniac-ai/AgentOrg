/**
 * Loaded into the cli a test runs (`--import`): its requests to npm's registry go, as the cli makes
 * them, to the stand-in at AGENTORG_TEST_REGISTRY instead, and a request to any other address is
 * refused. So nothing the cli asks reaches the network.
 */
const standIn = process.env.AGENTORG_TEST_REGISTRY;
if (!standIn) throw new Error("AGENTORG_TEST_REGISTRY names no stand-in registry.");
const fetched = globalThis.fetch;
globalThis.fetch = (async (input: string | URL, init?: RequestInit) => {
  const url = new URL(input);
  if (url.origin !== "https://registry.npmjs.org")
    throw new Error(`The cli asked ${url.origin}, which a test never lets it reach.`);
  return fetched(new URL(`${url.pathname}${url.search}`, standIn), init);
}) as typeof fetch;
