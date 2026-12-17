import type { BindingRecord } from "@agentorg/hub";

// Cleanup needs every matching exposure. Readiness requires the whole compatible set.
export function roleBindings(
  bindings: readonly BindingRecord[],
  consumer: string,
  provider: string,
  names: readonly string[],
) {
  const routes = bindings.filter(
    (b) =>
      b.consumer === consumer && b.provider === provider && b.exposed && names.includes(b.export),
  );
  const complete = names.every((name) => routes.some((b) => b.export === name && !b.mismatched));
  return { routes, complete };
}
