/**
 * Management's capability end: what it does through the unit and capability providers exposed to
 * it, `unit.provider` and `capability.provider` of the provider set, with its records and nothing
 * more. It takes nothing of management's other parts: what it calls of them, the hub end's calls,
 * the agent end's giving and the build's queue and wiring, it is handed.
 *
 * It keeps what is on offer, as read from the capability providers: the agent end tells it to each
 * agent holding control, and reads it from here. It reads what the unit providers offer, how a
 * connection or a unit's instance stands, and removes a connection.
 *
 * Capabilities mounted on agents through management: each made by a connected capability provider,
 * kept in the agent's record with its arguments, and taken off through the same provider.
 *
 * Management keeps the record. Whoever is bound to `agents@1` mounts and unmounts, the person or
 * another program; an agent mounts through its control's tools, on itself and the agents it made.
 *
 * A capability mounted from the agent's own executor is held by that executor through the tree it
 * is given (`treeOf`), so it is kept, and the agent's provider given the tree and answered, before
 * the capability's provider is asked: the agent holds it by then. If the provider doesn't make it,
 * the record goes back as it was, and the agent is given that.
 *
 * The tree's other roots aren't mounted here, so none is mounted or unmounted through this:
 * `instructions` and `skills` are management's own, and the rest came with a unit.
 *
 * A `secret` argument goes to the provider's `mount` and nowhere else: it isn't kept, and a refusal
 * or a problem that echoes it says "…" in its place. So a capability with one isn't mounted again
 * with it when its agent starts; how it is, is for the step that rebuilds how agents are made.
 */
import {
  type ConnectionStatus,
  capabilityProvider,
  type HeldCapability,
  unitProvider,
} from "@agentorg/interfaces";
import { type Interface, type Log, NotConnected, Refused, type Slot } from "@agentorg/sdk";
import type { z } from "zod";
import type { ComputerAccess } from "./computers.js";
import { workFolder } from "./folders.js";
import {
  type AgentRecord,
  CONTROL_ROOT,
  holdsControl,
  keysOf,
  type MountRecord,
  type Offer,
  type Offered,
  OWN_ROOTS,
  type Records,
  type UnitRecord,
  unitControls,
} from "./records.js";

type Provider = Slot<typeof capabilityProvider>["call"];
type Units = Slot<typeof unitProvider>["call"];
type TheRecords = z.infer<typeof Records>;
type TheUnitRecord = z.infer<typeof UnitRecord>;
type Status = z.infer<typeof ConnectionStatus>;
type Made = Awaited<ReturnType<Provider["mount"]>>;
type TheAgent = z.infer<typeof AgentRecord>;
type Root = z.infer<typeof MountRecord>;
type Held = z.infer<typeof HeldCapability>;
/** How a mount stands, as its provider says it. */
type Stood = { state: Held["state"]; detail?: string };
const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));
type Json = Root["arguments"][string];
/** A template of capabilities, as mounting one reads it: what its capabilities are, in order. */
type TheTemplate = {
  id: string;
  title: string;
  capabilities: { provider: string; capability: string; arguments: Record<string, Json> }[];
};
type Problem = { path?: string; message: string };
type Mounting = { mounted: string } | { problems: Problem[] };
interface Input {
  agent: string;
  provider: string;
  capability: string;
  arguments: Record<string, Json>;
}

export interface MountParts {
  /** Management's own id. */
  self: string;
  /** The providers of an interface exposed to management now, as this Hub connection has them. */
  exposed<T>(iface: Interface): { actor: string; call: T }[];
  /** The hub end's calls it makes. */
  hub: {
    computers?: ComputerAccess;
    /** `hub.actors@1`'s `get`, made once, as given. */
    actorOf(input: { actorId: string }): Promise<{ connected: boolean }>;
    /** `hub.actors@1`'s `close`, made once, as given. */
    closeActor(input: { actorId: string }): Promise<unknown>;
  };
  records: TheRecords;
  save(): void;
  log: Log;
  recordOf(agent: string): TheAgent;
  /** A connection's provider's id for it. */
  instanceOf(connection: string): string;
  /** Which unit made a connection, if one did. */
  unitMaking(connection: string): TheUnitRecord | undefined;
  /** What every one of these answers; one that doesn't is logged and left out. */
  fromEach<T, R>(list: T[], read: (one: T) => Promise<R>): Promise<R[]>;
  /** One change to an agent at a time. */
  serial<T>(agent: string, work: () => T | Promise<T>): Promise<T>;
  /** What is mounted on the agent changed: give its provider its list. Settles once answered. */
  changed(agent: string): Promise<void>;
  /** Give the agent's provider its list, with no word to the agent: settles once answered. */
  give(agent: string): Promise<void>;
  /** Have an agent that holds control no more reach management's tools, or other agents, by it. */
  unreachControl(agent: string): Promise<void>;
  /** Wire what a provider made for a mount, all or none; what it wired is kept on the mount. */
  wire(
    agent: string,
    record: TheAgent,
    root: Root,
    made: NonNullable<Extract<Made, { mounted: string }>["made"]>,
    skillOf: (name: string, path: string) => Promise<string>,
  ): Promise<NonNullable<Root["made"]>>;
  /** Take off what was wired of a mount. */
  unwire(agent: string, record: TheAgent, root: Root): Promise<void>;
  /**
   * Control's arguments, settled as its control unit's answers are, and what is wrong with them;
   * given by an agent, held to its own control.
   */
  settleControl(
    record: TheAgent,
    given: Record<string, Json>,
    by: string,
  ): Promise<{ values: Record<string, unknown>; problems: { field?: string; message: string }[] }>;
  /** Give the agent what mounted control gives, as its control unit does; what it gave is kept. */
  wireControl(agent: string, record: TheAgent): Promise<NonNullable<Root["made"]>>;
  /** A capability provider's name on the Hub. */
  nameOf(actor: string): Promise<string>;
}

/** A problem with a field of a form, at its path among the arguments. */
const atPath = ({ field, message }: { field?: string; message: string }): Problem => ({
  ...(field ? { path: `/${field}` } : {}),
  message,
});
const isObject = (value: unknown): value is Record<string, Json> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const alreadyGone = (error: unknown) => error instanceof Refused && error.code === "unknown";
const ownRoot = (name: string) =>
  new Refused("forbidden", `${name} is management's own: it is never mounted or unmounted.`);

/** The top-level properties the schema marks `secret`. */
const secretsOf = (schema: Record<string, Json>) => {
  const properties = schema.properties;
  if (!properties || typeof properties !== "object" || Array.isArray(properties)) return [];
  return Object.entries(properties).flatMap(([name, property]) =>
    property && typeof property === "object" && !Array.isArray(property) && property.secret === true
      ? [name]
      : [],
  );
};

/** Each string a secret argument holds, to be said as "…" wherever it is echoed. */
const valuesOf = (given: Record<string, Json>, secrets: string[]) =>
  secrets.flatMap((name) => {
    const value = given[name];
    return typeof value === "string" && value.length > 0 ? [value] : [];
  });
const redact = (text: string, values: string[]) =>
  values.reduce((said, value) => said.split(value).join("…"), text);
const redacted = (error: unknown, values: string[]) => {
  if (values.length === 0) return error;
  if (error instanceof Refused) return new Refused(error.code, redact(error.message, values));
  return new Error(redact(error instanceof Error ? error.message : String(error), values));
};

/** Every capability mounted under `name` in the agent's own list, at any depth. */
const under = (held: Held[], name: string) => {
  const found: Held[] = [];
  const parents = new Set([name]);
  for (let grew = true; grew; ) {
    grew = false;
    for (const one of held)
      if (one.parent && parents.has(one.parent) && !parents.has(one.name)) {
        parents.add(one.name);
        found.push(one);
        grew = true;
      }
  }
  return held.filter((one) => found.includes(one));
};

/**
 * Management's capability end for one Hub connection: the unit and capability providers exposed to
 * it, what is on offer, a connection's status and removal, and what is mounted through management.
 */
export function createMounts(parts: MountParts) {
  const {
    self,
    exposed,
    hub,
    records,
    save,
    log,
    recordOf,
    instanceOf,
    unitMaking,
    fromEach,
    serial,
    changed,
    give,
  } = parts;
  const unitProviders = () => exposed<Units>(unitProvider);
  const capabilityProviders = () =>
    exposed<Provider>(capabilityProvider).filter(({ actor }) => !hub.computers?.family(actor));
  /** Whether a root of the agent's tree came with a unit: its control, or a plugin of one. */
  const fromUnit = (record: TheAgent, mounted: string) =>
    mounted === CONTROL_ROOT
      ? unitControls(record, self)
      : record.capabilities.some(({ plugins = [] }) =>
          plugins.some((plugin) => plugin.name === mounted),
        );
  const providerOf = (actor: string) => capabilityProviders().find((one) => one.actor === actor);
  /** Take a root off through its provider; one the provider no longer has is gone already. */
  const takeOff = async (agent: string, root: Root) => {
    if (!root.providerMounted) return;
    const provider = providerOf(root.provider);
    if (!provider) throw new Refused("not_connected", "Its provider can't be reached now.");
    try {
      await provider.call.unmount({ agent, mounted: root.providerMounted });
    } catch (error) {
      if (!alreadyGone(error)) throw error;
    }
  };

  /** Mount a capability through its provider, in the agent's queue: as a template's, with `parent`. */
  const mountOne = async (input: Input, by: string, parent?: string): Promise<Mounting> => {
    hub.computers?.exclude(input.provider);
    const { agent, capability } = input;
    const record = recordOf(agent);
    if (OWN_ROOTS.includes(capability)) throw ownRoot(capability);
    const provider = providerOf(input.provider);
    if (!provider)
      throw new Refused("unknown", `${input.provider} isn't a connected capability provider.`);
    const defined = (await provider.call.capabilities({})).capabilities.find(
      (one) => one.id === capability,
    );
    if (!defined)
      throw new Refused("unknown", `${input.provider} offers no capability ${capability}.`);
    // Held once, whether it was mounted or built by a unit, unless it may be held many times.
    if (
      !defined.many &&
      (record.mounted.some((one) => one.capability === capability) ||
        record.capabilities.some((one) => one.id === capability) ||
        (capability === CONTROL_ROOT && unitControls(record, self)))
    )
      throw new Refused("state", `It holds a ${defined.title} already.`);
    // Control's arguments are its control unit's answers, settled as they are: what it gates
    // is management's, and its provider takes none.
    let given = input.arguments;
    if (capability === CONTROL_ROOT) {
      const settled = await parts.settleControl(record, input.arguments, by);
      if (settled.problems.length) return { problems: settled.problems.map(atPath) };
      given = settled.values as Record<string, Json>;
    }
    const secrets = secretsOf(defined.arguments);
    const echoed = valuesOf(input.arguments, secrets);
    const root: Root = {
      mounted: `mnt_${crypto.randomUUID().replaceAll("-", "")}`,
      provider: input.provider,
      providerMounted: "",
      capability,
      title: defined.title,
      arguments: Object.fromEntries(
        Object.entries(given).filter(([name]) => !secrets.includes(name)),
      ),
      by,
      ...(parent ? { parent } : {}),
    };
    record.mounted.push(root);
    save();
    await changed(agent);
    const unkeep = () => {
      record.mounted = record.mounted.filter((one) => one !== root);
      save();
      changed(agent);
    };
    let made: Awaited<ReturnType<Provider["mount"]>>;
    try {
      made = await provider.call.mount({
        agent,
        capability,
        arguments: capability === CONTROL_ROOT ? {} : input.arguments,
      });
    } catch (error) {
      unkeep();
      throw redacted(error, echoed);
    }
    if ("problems" in made) {
      unkeep();
      return {
        problems: made.problems.map((problem) => ({
          ...problem,
          message: redact(problem.message, echoed),
        })),
      };
    }
    root.providerMounted = made.mounted;
    save();
    // What it made outside the agent is wired as an applied unit's is, and control is given
    // what its unit gives: if it can't be, the mount is undone whole.
    const { made: outside } = made;
    const wiring =
      capability === CONTROL_ROOT
        ? () => parts.wireControl(agent, record)
        : outside
          ? () =>
              parts.wire(
                agent,
                record,
                root,
                outside,
                async (name, path) => (await provider.call.skill({ capability, name, path })).text,
              )
          : undefined;
    if (wiring)
      try {
        root.made = await wiring();
        save();
      } catch (error) {
        await takeOff(agent, root).catch(() => {});
        unkeep();
        throw redacted(error, echoed);
      }
    // What was wired, such as its skills, is the agent's too.
    if (wiring) await parts.give(agent);
    return { mounted: root.mounted };
  };

  /**
   * Take a root off: off the record first, so the agent's settings no longer name it, then
   * through its provider. One that can't go is put back, whole, to be tried again. A template's
   * goes with each it mounted, last first.
   */
  const unmountOne = async (agent: string, mounted: string) => {
    const record = recordOf(agent);
    for (const child of record.mounted.filter((one) => one.parent === mounted).reverse())
      await unmountOne(agent, child.mounted);
    const at = record.mounted.findIndex((one) => one.mounted === mounted);
    const root = record.mounted[at];
    if (!root) {
      if (OWN_ROOTS.includes(mounted)) throw ownRoot(mounted);
      if (fromUnit(record, mounted))
        throw new Refused("state", "This came with a unit: remove the unit.");
      throw new Refused("unknown", `${agent} has nothing mounted as ${mounted}.`);
    }
    record.mounted.splice(at, 1);
    save();
    await changed(agent);
    try {
      await takeOff(agent, root);
    } catch (error) {
      record.mounted.splice(Math.min(at, record.mounted.length), 0, root);
      save();
      changed(agent);
      throw error;
    }
    await parts.unwire(agent, record, root);
    await parts.give(agent);
    if (root.capability === CONTROL_ROOT && !holdsControl(record, self))
      await parts.unreachControl(agent);
    return {};
  };

  /**
   * Mount a template: each capability it lists, through its provider, as the template's own, all
   * or none. What is given under a capability's key overrides the template's arguments for it. A
   * required argument left empty is a problem at `/<key>/<argument>`, and nothing is mounted.
   */
  const mountTemplate = async (
    input: { agent: string; template: TheTemplate; arguments: Record<string, Json> },
    by: string,
  ): Promise<Mounting> => {
    const { agent, template } = input;
    const record = recordOf(agent);
    if (record.mounted.some((one) => one.capability === template.id))
      throw new Refused("state", `It holds a ${template.title} already.`);
    const keys = keysOf(template);
    const problems: Problem[] = Object.keys(input.arguments)
      .filter((key) => !keys.includes(key))
      .map((key) => ({ path: `/${key}`, message: `${template.title} has no ${key}.` }));
    const named = await Promise.all(
      capabilityProviders().map(async (one) => ({ ...one, name: await parts.nameOf(one.actor) })),
    );
    const children: (Input & { key: string })[] = [];
    const kept: Record<string, Json> = {};
    for (const [at, one] of template.capabilities.entries()) {
      const key = keys[at] as string;
      const given = input.arguments[key] ?? {};
      if (!isObject(given)) {
        problems.push({ path: `/${key}`, message: `${key}'s arguments must be an object.` });
        continue;
      }
      const provider = named.find(({ name }) => name === one.provider);
      if (!provider) {
        problems.push({ path: `/${key}`, message: `${one.provider} isn't connected.` });
        continue;
      }
      const defined = (await provider.call.capabilities({})).capabilities.find(
        ({ id }) => id === one.capability,
      );
      if (!defined) {
        problems.push({
          path: `/${key}`,
          message: `${one.provider} offers no capability ${one.capability}.`,
        });
        continue;
      }
      const args = { ...one.arguments, ...given };
      const schema = defined.arguments as Record<string, Json>;
      const properties = isObject(schema.properties) ? schema.properties : {};
      const required = Array.isArray(schema.required) ? schema.required.map(String) : [];
      for (const name of required)
        if (args[name] === undefined || args[name] === "") {
          const property = properties[name];
          const title = isObject(property) && property.title ? String(property.title) : name;
          problems.push({ path: `/${key}/${name}`, message: `${title} must be given.` });
        }
      const secrets = secretsOf(schema);
      kept[key] = Object.fromEntries(
        Object.entries(given).filter(([name]) => !secrets.includes(name)),
      );
      children.push({
        key,
        agent,
        provider: provider.actor,
        capability: one.capability,
        arguments: args,
      });
    }
    if (problems.length) return { problems };
    const root: Root = {
      mounted: `mnt_${crypto.randomUUID().replaceAll("-", "")}`,
      provider: self,
      providerMounted: "",
      capability: template.id,
      title: template.title,
      arguments: kept,
      by,
    };
    record.mounted.push(root);
    save();
    changed(agent);
    // Each in the template's order; one that isn't mounted takes the rest off with the template.
    const undo = () => unmountOne(agent, root.mounted).catch(() => {});
    for (const { key, ...child } of children) {
      let made: Mounting;
      try {
        made = await mountOne(child, by, root.mounted);
      } catch (error) {
        await undo();
        throw error;
      }
      if ("problems" in made) {
        await undo();
        return {
          problems: made.problems.map(({ path, message }) => ({
            path: `/${key}${path ?? ""}`,
            message,
          })),
        };
      }
    }
    return { mounted: root.mounted };
  };

  /** What capability providers offer, each naming its provider: control's arguments are management's. */
  const offered = async () =>
    (
      await fromEach(capabilityProviders(), async ({ actor, call }) =>
        (await call.capabilities({})).capabilities.map((one) => ({ ...one, provider: actor })),
      )
    ).flat();
  /** What the capability providers offer, as an agent holding control is told it: kept as read. */
  let onOffer: Offered[] = [];
  /** The read of it under way, if one is. */
  let readingOffers: Promise<void> | undefined;
  /**
   * Read what is on offer again: as a provider comes or goes, and as management starts. When
   * it changed, each agent holding control is given its list again, which tells it. One read
   * at a time, and one more after it for whatever asked while it ran.
   */
  let readAgain = false;
  const readOffers = () => {
    readAgain = true;
    readingOffers ??= (async () => {
      while (readAgain) {
        readAgain = false;
        const now = (await offered()).map(({ id, title, description }) => ({
          id,
          title,
          description,
        }));
        if (JSON.stringify(now) === JSON.stringify(onOffer)) continue;
        onOffer = now;
        for (const [agent, record] of Object.entries(records.agents))
          if (holdsControl(record, self)) void give(agent);
      }
    })()
      .catch((error) => log.warn(`Reading what is on offer: ${messageOf(error)}`))
      .finally(() => {
        readingOffers = undefined;
        // Asked again as this one ended.
        if (readAgain) readOffers();
      });
  };
  /** Every unit the unit providers offer now; one that doesn't answer offers none. */
  const unitsOffered = (setup = false) =>
    fromEach(
      unitProviders().filter(({ actor }) => setup || !hub.computers?.family(actor)),
      async ({ actor, call }) => {
        const name = await parts.nameOf(actor);
        const { units } = await call.units({});
        if (
          hub.computers?.family(actor) &&
          (!hub.computers.available(actor) ||
            units.length !== 1 ||
            !units[0] ||
            !workFolder(units[0]))
        )
          return [];
        return units.map((unit): Offer => ({ unit, provider: actor, providerName: name, call }));
      },
    );
  const statusOf = async (unit: Pick<TheUnitRecord, "provider" | "providerInstance">) =>
    unit.provider === self
      ? { state: "connected" as const, detail: undefined, connections: [] }
      : unitProviders()
          .find((one) => one.actor === unit.provider)
          ?.call.status({ instance: unit.providerInstance });
  const DOWN = { state: "down" as const, detail: "Its provider can't be reached." };
  /** How one connection a unit made stands, as its unit says. */
  const unitConnectionStatus = async (
    unit: Pick<TheUnitRecord, "provider" | "providerInstance">,
    connection: string,
  ): Promise<z.infer<typeof ConnectionStatus>> => {
    if (unit.provider === self) return { state: "connected", tools: [] };
    try {
      const found = (await statusOf(unit))?.connections.find(
        (one) => one.connection === connection,
      );
      if (found) {
        const { connection: _, ...status } = found;
        return status;
      }
    } catch (error) {
      log.warn(`A unit's status: ${messageOf(error)}`);
    }
    return { ...DOWN, tools: [] };
  };
  const connectionStatus = async (connection: string): Promise<Status> => {
    const unit = unitMaking(connection);
    if (unit) return unitConnectionStatus(unit, connection);
    const origin = records.connections[connection];
    if (!origin) {
      // Exposed by hand, so no provider is known: the Hub says whether it is there.
      const { connected } = await hub.actorOf({ actorId: connection });
      return { state: connected ? "connected" : "down", tools: [] };
    }
    return unitConnectionStatus(
      { provider: origin.provider, providerInstance: instanceOf(connection) },
      connection,
    );
  };
  /** Remove a connection through its provider; one that has lost it leaves only the Actor. */
  const removeConnection = async (connection: string, provider: string) => {
    const maker = unitProviders().find((one) => one.actor === provider);
    try {
      if (maker) return void (await maker.call.remove({ instance: instanceOf(connection) }));
    } catch (error) {
      if (!alreadyGone(error)) throw error;
    }
    await hub.closeActor({ actorId: connection });
  };

  return {
    /** The unit providers exposed to management now. */
    unitProviders,
    /** The capability providers exposed to management now. */
    capabilityProviders,
    /** What the capability providers offer now, each naming its provider. */
    offered,
    readOffers,
    /** What is on offer, as kept: read when called. */
    onOffer: () => onOffer,
    /** The read of what is on offer under way, if one is: read when called. */
    offersRead: () => readingOffers,
    unitsOffered,
    /** `unit.provider`'s `live` of one of `unitProviders`, made once, as given. */
    live: (provider: { actor: string; call: Units }, input: Parameters<Units["live"]>[0]) => {
      hub.computers?.exclude(provider.actor);
      return provider.call.live(input);
    },
    /** `unit.provider`'s `units` of one of `unitProviders`, made once, as given. */
    kinds: async (provider: { actor: string; call: Units }) =>
      hub.computers?.family(provider.actor) ? { units: [] } : provider.call.units({}),
    /** `unit.provider`'s `apply` of one of `unitProviders`, made once, as given. */
    makeConnection: async (
      provider: { actor: string; call: Units },
      input: Parameters<Units["apply"]>[0],
    ) => {
      if (hub.computers?.family(provider.actor))
        throw new Refused("forbidden", "A computer connection needs a managed agent.");
      return provider.call.apply(input);
    },
    /** `unit.provider`'s `remove` of one of `unitProviders`, made once, as given. */
    removeInstance: (provider: { call: Units }, input: Parameters<Units["remove"]>[0]) =>
      provider.call.remove(input),
    /** How a unit's instance stands, as its provider says: none while its provider isn't here. */
    statusOf,
    /** How a connection stands, as its provider says; one exposed by hand, as the Hub says. */
    connectionStatus,
    removeConnection,
    mount: (input: Input, by: string) => serial(input.agent, () => mountOne(input, by)),
    mountTemplate: (
      input: { agent: string; template: TheTemplate; arguments: Record<string, Json> },
      by: string,
    ) => serial(input.agent, () => mountTemplate(input, by)),
    unmount: ({ agent, mounted }: { agent: string; mounted: string }) =>
      serial(agent, () => unmountOne(agent, mounted)),

    /**
     * Every root of a removed agent, last first: off the record first, so the agent's settings no
     * longer name it, then through its provider, as `unmount` does. One whose provider is away, or
     * has lost it, simply goes; one that can't go is put back, and leaves the agent to be tried
     * again.
     */
    async unmountAll(agent: string, record: TheAgent) {
      for (const root of [...record.mounted].reverse()) {
        const at = record.mounted.indexOf(root);
        record.mounted.splice(at, 1);
        save();
        await changed(agent);
        try {
          await takeOff(agent, root);
        } catch (error) {
          if (!(error instanceof Refused && error.code === "not_connected")) {
            record.mounted.splice(Math.min(at, record.mounted.length), 0, root);
            save();
            changed(agent);
            throw error;
          }
          log.warn("A capability's provider can't be reached as its agent is removed.", {
            agent,
            mounted: root.mounted,
          });
        }
        await parts.unwire(agent, record, root);
        await parts.give(agent);
      }
    },

    /**
     * What was mounted on the agent, each with its state and what is mounted under it, as the
     * agent says them. With no word from the agent, a root has no state and no children. With
     * `parents`, each mounted as a template's names the template's mount.
     */
    tree(
      record: TheAgent,
      held: Held[] | undefined,
      outside: Map<string, Stood> = new Map(),
      parents = false,
    ) {
      return record.mounted.map(({ providerMounted: _, made: __, parent, ...root }) => {
        // One a provider outside the agent made says how it stands through that provider.
        const stood = outside.get(root.mounted);
        const own = stood
          ? undefined
          : held?.find((one) => one.name === root.capability && !one.parent);
        const said = stood ?? own;
        return {
          ...root,
          ...(parents && parent ? { parent } : {}),
          ...(said ? { state: said.state, ...(said.detail ? { detail: said.detail } : {}) } : {}),
          children: own && held ? under(held, own.name) : [],
        };
      });
    },

    /**
     * How each mount a provider outside the agent made stands, by its mount, as that provider says:
     * asked when a person or a program reads the agent, never in its turn. One the provider no
     * longer has is failed, and one whose provider can't be reached now is down.
     */
    async outside(agent: string, record: TheAgent) {
      const asked = record.mounted.filter(
        (one) => one.providerMounted && one.provider !== record.provider && one.provider !== self,
      );
      const said = await Promise.all(
        asked.map(async (root): Promise<[string, Stood]> => {
          const provider = providerOf(root.provider);
          if (!provider)
            return [root.mounted, { state: "down", detail: "Its provider can't be reached now." }];
          try {
            const { state, detail } = await provider.call.status({
              agent,
              mounted: root.providerMounted,
            });
            return [root.mounted, { state, ...(detail ? { detail } : {}) }];
          } catch (error) {
            const away =
              error instanceof NotConnected ||
              (error instanceof Refused && error.code === "not_connected");
            return [
              root.mounted,
              alreadyGone(error)
                ? { state: "failed", detail: "Its provider no longer has it." }
                : away
                  ? { state: "down", detail: "Its provider can't be reached now." }
                  : {
                      state: "down",
                      detail: `Its provider didn't say how it stands: ${messageOf(error)}`.slice(
                        0,
                        2000,
                      ),
                    },
            ];
          }
        }),
      );
      return new Map(said);
    },
  };
}

export type CapabilityEnd = ReturnType<typeof createMounts>;
