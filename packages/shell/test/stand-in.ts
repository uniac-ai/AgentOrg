// A stand-in for the gateway: it serves the built shell and speaks its `/api`, with management and
// each agent's chat scripted. Every call and event is checked against the real interfaces, so the
// pages can't drift from the contracts.
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { extname } from "node:path";
import {
  type Activity,
  agents as agentsInterface,
  chat as chatInterface,
  connections as connectionsInterface,
  creation as creationInterface,
  hubBindings,
  LATEST_TEXT_MAX,
  type ProviderLoginState,
  skills as skillsInterface,
} from "@agentorg/interfaces";
import { type WebSocket, WebSocketServer } from "ws";
import type { z } from "zod";

const DIST = new URL("../dist/", import.meta.url);
/** A page's picture, 80 by 50, as `screencast@1` sends it. */
const JPEG = Buffer.from(
  "/9j/4AAQSkZJRgABAQAAAQABAAD/4gHYSUNDX1BST0ZJTEUAAQEAAAHIAAAAAAQwAABtbnRyUkdCIFhZWiAH4AABAAEAAAAAAABhY3NwAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAQAA9tYAAQAAAADTLQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAlkZXNjAAAA8AAAACRyWFlaAAABFAAAABRnWFlaAAABKAAAABRiWFlaAAABPAAAABR3dHB0AAABUAAAABRyVFJDAAABZAAAAChnVFJDAAABZAAAAChiVFJDAAABZAAAAChjcHJ0AAABjAAAADxtbHVjAAAAAAAAAAEAAAAMZW5VUwAAAAgAAAAcAHMAUgBHAEJYWVogAAAAAAAAb6IAADj1AAADkFhZWiAAAAAAAABimQAAt4UAABjaWFlaIAAAAAAAACSgAAAPhAAAts9YWVogAAAAAAAA9tYAAQAAAADTLXBhcmEAAAAAAAQAAAACZmYAAPKnAAANWQAAE9AAAApbAAAAAAAAAABtbHVjAAAAAAAAAAEAAAAMZW5VUwAAACAAAAAcAEcAbwBvAGcAbABlACAASQBuAGMALgAgADIAMAAxADb/2wBDAA0JCgsKCA0LCgsODg0PEyAVExISEyccHhcgLikxMC4pLSwzOko+MzZGNywtQFdBRkxOUlNSMj5aYVpQYEpRUk//2wBDAQ4ODhMREyYVFSZPNS01T09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT0//wAARCAAyAFADASIAAhEBAxEB/8QAGAABAQEBAQAAAAAAAAAAAAAAAAUHAwb/xAAmEAEAAAQEBgMBAAAAAAAAAAAAAQIEEQMFFlQGEjVBo9FhgrJx/8QAGQEBAQADAQAAAAAAAAAAAAAAAAIBAwQF/8QAJREAAgEDAAsBAAAAAAAAAAAAAAECAxETBBIUFVFSYWKRoeEx/9oADAMBAAIRAxEAPwDRgEmQAAAAAAAAAAn1WdZdSVE2BUVHJiSWvLyTRteF+0PlUYSk7RVzDkl+soCVqPKN345/RqPKN345/S8FXlfgnJDiiqJWo8o3fjn9Go8o3fjn9GCryvwMkOKKo40tTg1dPLj08/Phz3tNaML2jbv/AB2ammnZlp3AAA8BxP1+p+n4g9+N+j18Mta1zXVp5Fa5lY1Qdu8u338OfZOplY1QN5dvv4Nk6krhjoFN9/3FVB5tSWvJy4nXFaqSACTIAAAAAAAAAAAH/9k=",
  "base64",
);
const TYPES: Record<string, string> = {
  ".html": "text/html",
  ".js": "text/javascript",
  ".css": "text/css",
};
export const SESSION = "stand-in-session";
const PERSON = "person";

/** A message as `history` gives it, with what became of it once the party said it. */
type Message = z.output<typeof chatInterface.methods.history.output>["messages"][number];
type Status = z.output<typeof chatInterface.methods.state.output>;
type Conversation = z.output<typeof chatInterface.events.chat.payload>;
type Problem = NonNullable<Conversation["problem"]>;
type ChatEvent = keyof typeof chatInterface.events;
/** Something an agent holds besides its Work, and how it stands. */
export interface Held {
  title: string;
  state: "connected" | "connecting" | "down";
  detail?: string;
  /** How many surfaces it gives, and the slots its tools come through. */
  surfaces: number;
  /** The protocols of the surfaces it declares, in their order; `surface<n>@1` where unsaid. */
  protocols?: string[];
  slots: string[];
  /** Its views, a facts view's fixed rows with it; and what its `about` operation answers. */
  views?: z.input<typeof agentsInterface.methods.get.output>["capabilities"] extends
    | (infer C)[]
    | undefined
    ? C extends { views: infer V }
      ? V
      : never
    : never;
  about?: { label: string; value: string; caution?: true; note?: string }[];
  /** Down, the ways forward its state offers, and the unit it was built from. */
  ways?: {
    title: string;
    description?: string;
    unit: string;
    values: Record<string, string | number | boolean | string[]>;
  }[];
  from?: string;
  /**
   * `false`: it has no part outside the agent, so the person has no slots to it, and it stands as
   * the agent does. Today's contract still gives every capability the person's slots, so `get`'s
   * answer loses them once it is read.
   */
  person?: false;
}
/** One change in the control log, as `agents.activity` says it. */
export type Change = z.output<typeof agentsInterface.methods.activity.output>["entries"][number];
/** A piece of an agent's work with every entry it has: `work` answers the latest, and pages. */
export type Work = Omit<z.input<typeof Activity>["works"][number], "more">;
export type Creatable = z.output<
  typeof agentsInterface.methods.creatable.output
>["creatables"][number];
export type Units = z.output<typeof agentsInterface.methods.units.output>;
export type Template = z.output<
  typeof agentsInterface.methods.templates.output
>["templates"][number];
type StackProblem = z.output<typeof agentsInterface.methods.check.output>["problems"][number];
type AgentStatus = z.output<typeof agentsInterface.methods.list.output>["agents"][number]["status"];
type Connection = {
  connection: string;
  name: string;
  origin?: z.output<typeof agentsInterface.methods.get.output>["mcp"][number]["origin"];
  status: z.output<typeof agentsInterface.methods.get.output>["mcp"][number]["status"];
};
export interface Agent {
  agent: string;
  name: string;
  status: AgentStatus;
  provider: string;
  creatable: string;
  skills: { name: string; description: string; instance?: string }[];
  mcp: { slot: string; connection: string; instance?: string }[];
  purpose?: string;
  avatar?: string;
  /** The template it started from. */
  template?: string;
  units?: z.output<typeof agentsInterface.methods.get.output>["units"];
  /** The model chosen for it; none is its provider's default. */
  model?: string;
  /** Its pieces of work, newest first, as its Work capability holds them. None by default. */
  works?: Work[];
  /** Its own model request being tried again, as its Work says it with its latest pieces. */
  retrying?: Work["retrying"];
  /** What it holds besides its Work, each with how it stands, as `capability@1` says it. */
  held?: Held[];
  /**
   * The person's conversation with it, which a test speaks in through `addMessage`, with the
   * agent's status: whether it works. It has begun once something is said in it. Its `problem` is
   * why its last message got no answer, until its next reply.
   */
  chat: { status: Status; messages: Message[]; problem?: Problem };
  /** Its conversations with other parties, by who they are: listed, and read by the person. */
  others?: { with: string; messages: Message[]; problem?: Problem }[];
}

const at = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();
const text = (id: string, role: "user" | "assistant", body: string, ago: number): Message => ({
  id,
  role,
  text: body,
  at: at(ago),
});

const GITHUB = [{ name: "search_issues" }, { name: "get_issue", description: "Reads one issue" }];
const ORIGIN = { provider: "local", madeBy: PERSON, at: at(600) };

function seed() {
  const connections = new Map<string, Connection>(
    [
      {
        connection: "c-github",
        name: "GitHub acme",
        origin: { ...ORIGIN, kind: "url", target: "https://api.githubcopilot.com/mcp" },
        status: { state: "connected" as const, tools: GITHUB },
      },
      {
        connection: "c-linear",
        name: "Linear",
        origin: { ...ORIGIN, kind: "url", target: "https://mcp.linear.app/mcp" },
        status: {
          state: "down" as const,
          detail: "The server didn't answer.",
          tools: [],
        },
      },
      {
        connection: "c-notes",
        name: "Notes for Research",
        origin: {
          ...ORIGIN,
          kind: "command",
          target: "notes-server ~/notes",
          madeBy: "management",
          madeFor: "a-research",
        },
        status: { state: "connected" as const, tools: [{ name: "read_note" }] },
      },
      {
        connection: "c-postgres",
        name: "Postgres analytics",
        origin: { ...ORIGIN, kind: "command", target: "postgres-mcp localhost:5432" },
        status: { state: "connected" as const, tools: [{ name: "query" }] },
      },
    ].map((c) => [c.connection, c]),
  );
  const base = { provider: "bundled", creatable: "assistant" };
  const running: AgentStatus = { state: "running" };
  const agents = new Map<string, Agent>(
    (
      [
        {
          ...base,
          agent: "a-research",
          name: "Research",
          status: running,
          skills: [{ name: "cite-sources", description: "Links every claim to its source" }],
          mcp: [
            { slot: "notes", connection: "c-notes" },
            { slot: "github", connection: "c-github" },
          ],
          chat: {
            status: { state: "working" },
            messages: [text("m1", "user", "Why are checkouts failing?", 8)],
          },
        },
        {
          ...base,
          agent: "a-reviewer",
          name: "Reviewer",
          status: running,
          skills: [],
          mcp: [{ slot: "github", connection: "c-github" }],
          chat: {
            status: { state: "idle" },
            messages: [text("m3", "assistant", "**Reviewed** #482 with 3 comments\nMore", 12)],
          },
        },
        {
          ...base,
          agent: "a-triage",
          name: "Triage",
          status: running,
          skills: [],
          mcp: [{ slot: "linear", connection: "c-linear" }],
          chat: { status: { state: "idle" }, messages: [] },
        },
        {
          ...base,
          agent: "a-weekly",
          name: "Weekly report",
          status: { state: "stopped" },
          skills: [],
          mcp: [],
          chat: { status: { state: "idle" }, messages: [] },
        },
        {
          ...base,
          agent: "a-broken",
          name: "Broken",
          status: { state: "down", detail: "Its program exited." },
          skills: [],
          mcp: [],
          chat: { status: { state: "idle" }, messages: [] },
        },
      ] satisfies Agent[]
    ).map((a) => [a.agent, a]),
  );
  return { connections, agents };
}

const CREATABLES: Creatable[] = [
  {
    provider: "bundled",
    id: "assistant",
    title: "Assistant",
    description: "Chats and uses what you connect",
    instructions: "Help.",
    asks: [],
  },
  {
    provider: "bundled",
    id: "reviewer",
    title: "Code reviewer",
    description: "Reviews pull requests",
    instructions: "Review.",
    asks: [
      { id: "repo", title: "Repository", description: "Owner and name" },
      { id: "note", title: "Note", optional: true },
    ],
  },
];

const IDENTITY = { provider: "units", providerName: "AgentOrg" };
const SKILLS = (...names: string[]) => names.map((name) => ({ name, files: ["SKILL.md"] }));
const UNITS: Units["units"] = [
  {
    ...IDENTITY,
    id: "computer",
    title: "Computer",
    description: "Terminal, files and a browser",
    // A stack holds it once, as the service's own does.
    once: true,
    needs: [],
    gives: { slots: [], skills: [], results: ["computer"] },
    form: [
      {
        id: "where",
        type: "choice",
        value: "string",
        title: "Where it resides",
        description: "Where its computer runs.",
        required: true,
        options: [
          {
            value: "local",
            title: "This computer",
            description: "It acts as you on this Mac.",
            caution: true,
          },
          {
            value: "container",
            title: "Its own container",
            description: "Isolated from your files.",
          },
        ],
      },
      {
        id: "access",
        type: "choice",
        value: "string",
        title: "What it reaches",
        required: true,
        options: [
          {
            value: "none",
            title: "No files or terminal",
            description: "No file tools and no terminal.",
          },
          {
            value: "read",
            title: "Read-only files",
            description:
              "Reads files in the workspace directory. Cannot change them or run anything.",
            adds: { slots: [{ name: "computer" }], skills: SKILLS("files", "computer") },
          },
          {
            value: "terminal",
            title: "Files and terminal",
            description: "Runs any command, so it reaches every file and program you can.",
            adds: {
              slots: [{ name: "computer" }],
              skills: SKILLS("terminal", "files", "computer"),
            },
          },
        ],
      },
      {
        id: "browser",
        type: "toggle",
        value: "boolean",
        title: "With a browser",
        default: false,
        description: "A browser of its own. It can open any site.",
        adds: { slots: [{ name: "browser" }], skills: SKILLS("browser") },
      },
      {
        id: "workspace",
        type: "directory",
        value: "string",
        title: "Workspace directory",
        required: true,
        description: "The folder it works in. It is never deleted.",
        placeholder: "~/Agents/{name}",
        visible: { field: "where", in: ["local"] },
      },
      {
        id: "inside",
        type: "text",
        value: "string",
        title: "Path in the container",
        visible: { field: "where", in: ["container"] },
      },
      {
        id: "image",
        type: "text",
        value: "string",
        title: "Image",
        default: "agentorg/computer",
        visible: { field: "where", in: ["container"] },
      },
    ],
  },
  {
    ...IDENTITY,
    id: "web",
    title: "Web",
    description: "Search and fetch",
    needs: [],
    gives: { slots: [{ name: "web" }], skills: SKILLS("web-research"), results: [] },
    form: [
      {
        id: "service",
        type: "choice",
        value: "string",
        title: "Search service",
        default: "exa",
        options: [
          { value: "exa", title: "Exa", description: "No key needed." },
          { value: "tavily", title: "Tavily", description: "Needs your key." },
        ],
      },
      {
        id: "key",
        type: "secret",
        value: "secret",
        title: "Key",
        required: true,
        visible: { field: "service", in: ["tavily"] },
      },
    ],
  },
  {
    ...IDENTITY,
    id: "control",
    title: "Agent control",
    description: "Lets it make agents",
    needs: ["computer"],
    gives: { slots: [{ name: "agents" }], skills: [], results: [] },
    form: [
      {
        id: "limit",
        type: "number",
        value: "number",
        title: "Agents alive",
        min: 1,
        max: 20,
        default: 3,
        unit: "at once",
      },
      {
        id: "places",
        type: "choices",
        value: "strings",
        title: "Where they work",
        options: [
          { value: "own", title: "Its own computer" },
          { value: "new", title: "A new computer" },
        ],
      },
      {
        id: "shared",
        type: "connection",
        value: "string",
        title: "Place",
        visible: { field: "places", in: ["new"] },
      },
      { id: "colour", type: "colour-wheel", value: "string", title: "Colour" },
      { id: "ceiling", type: "dial", value: "number", title: "Ceiling" },
    ],
  },
];
/**
 * What the Computer unit asks where its connector states this computer, in the connector's words:
 * its own four questions, none after a choice of which computer.
 */
const STATED: Units["units"][number]["form"] = [
  {
    id: "workspace",
    type: "directory",
    value: "string",
    title: "Where its work happens",
    description: "It's told to work here. Not a wall: the rest of your computer is open to it.",
    placeholder: "~/Agents/{name}",
  },
  {
    id: "access",
    authority: "setting",
    type: "choice",
    value: "string",
    title: "What it reaches",
    required: true,
    default: "terminal",
    options: [
      {
        value: "terminal",
        title: "Files and terminal",
        description: "It can run any command.",
        adds: { slots: [{ name: "computer" }], skills: SKILLS("terminal", "files", "computer") },
      },
      {
        value: "files",
        title: "Files",
        description: "It can read and change files, but can't run anything.",
        adds: { slots: [{ name: "computer" }], skills: SKILLS("files", "computer") },
      },
      {
        value: "read",
        title: "Read-only files",
        description: "It can read files, but can't change them or run anything.",
        adds: { slots: [{ name: "computer" }], skills: SKILLS("files", "computer") },
      },
      {
        value: "none",
        title: "No files or terminal",
        description: "It has no files and can't run anything.",
      },
    ],
  },
  {
    id: "screen",
    authority: "setting",
    type: "choice",
    value: "string",
    title: "Screen",
    required: true,
    default: "off",
    options: [
      {
        value: "on",
        title: "Your screen",
        description: "It sees your screen and acts on it, as you would.",
        adds: { slots: [{ name: "screen" }], skills: SKILLS("screen") },
      },
      { value: "off", title: "No screen" },
    ],
  },
  {
    id: "ownBrowser",
    authority: "setting",
    type: "choice",
    value: "string",
    title: "Browser",
    required: true,
    default: "none",
    options: [
      {
        value: "yours",
        title: "Your browser",
        description: "Signed in as you: it acts as you on every site you're signed in to.",
        caution: true,
        adds: { slots: [{ name: "browser" }], skills: SKILLS("browser") },
      },
      { value: "none", title: "No browser" },
    ],
  },
];

/** One of the stated form's questions, by its id. */
const stated = (id: string) => STATED.find((field) => field.id === id) as (typeof STATED)[number];
const THIS_ONE = { field: "kind", in: ["this"] };
/**
 * What the Computer unit asks where something that makes computers is there, in its connector's
 * words: which computer first, then this one's questions or how a new one is made.
 */
const WHOLE: Units["units"][number]["form"] = [
  {
    id: "kind",
    type: "choice",
    value: "string",
    title: "Which computer",
    required: true,
    options: [
      {
        value: "this",
        title: "This computer",
        description:
          "The whole machine: your files, apps, screen and signed-in browser. It acts as you, with everything you can reach.",
        caution: true,
      },
      {
        value: "new",
        title: "A new computer",
        description: "Made for this agent and kept apart from yours.",
      },
    ],
  },
  { ...stated("workspace"), visible: THIS_ONE },
  {
    id: "made",
    type: "choice",
    value: "string",
    title: "Made as",
    required: true,
    default: "container",
    visible: { field: "kind", in: ["new"] },
    options: [
      {
        value: "container",
        title: "A container on this machine",
        description: "Commands and files, apart from yours.",
      },
      {
        value: "remote",
        title: "At another address",
        description: "A computer provider there makes it.",
      },
    ],
  },
  stated("access"),
  { ...stated("screen"), visible: THIS_ONE },
  { ...stated("ownBrowser"), visible: THIS_ONE },
];

const TEMPLATES: Template[] = [
  {
    id: "assistant",
    shipped: true,
    title: "Assistant",
    description: "Does what you ask on a computer",
    base: { provider: "AgentOrg", creatable: "assistant" },
    units: [
      { provider: "AgentOrg", unit: "computer", values: { access: "terminal", browser: true } },
      { provider: "AgentOrg", unit: "web" },
    ],
  },
  {
    id: "old",
    title: "From elsewhere",
    description: "Made on another home",
    base: { provider: "AgentOrg", creatable: "assistant" },
    units: [{ provider: "Gone", unit: "mystery" }],
  },
];

/** The models every agent here can use. */
const MODELS = [
  { id: "fast", name: "Fast" },
  { id: "deep", name: "Deep" },
];
interface Spec {
  input: z.ZodType;
  output: z.ZodType;
}
interface Interface {
  methods: Record<string, Spec>;
}
class Refusal extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

export interface Call {
  slot: string;
  method: string;
  input: Record<string, unknown>;
}

export async function standIn(options: { creatables?: Creatable[] } = {}) {
  /** The address a sign-in gives. */
  let authorizeUrl = "https://auth.example/authorize";
  /** While held, what the record says of a message sent waits for the test to let it go. */
  let sendsHeld: Promise<void> | undefined;
  /** How many units were added to living agents, to name each one. */
  let added = 0;
  const { agents, connections } = seed();
  /** The models every agent here can use, its own copy. */
  const models = [...MODELS];
  const skills = [
    { name: "cite-sources", description: "Links every claim to its source" },
    { name: "weekly-numbers", description: "Writes the weekly summary" },
  ];
  const calls: Call[] = [];
  const notes = new Map<string, unknown>();
  const refusals = new Map<string, Refusal>();
  /** Calls refused every time, by `slot.method`, until a test answers them again. */
  const refusing = new Map<string, Refusal>();
  /** Calls that wait to be answered, by `slot.method`, until a test lets them go. */
  const holds = new Map<string, Promise<void>>();
  const subscribers = new Set<{
    socket: WebSocket;
    sub: number;
    slot: string;
    event: string;
  }>();
  let creatables = options.creatables ?? CREATABLES;
  let executors = [{ executor: "willow", revision: "r1", name: "Willow" }];
  const offers = () =>
    executors.flatMap(({ name, ...choice }) =>
      creatables.map((base) => ({ ...base, providerName: "AgentOrg", executorName: name, choice })),
    );
  type PlanState = z.output<typeof ProviderLoginState>;
  const plans = new Map<string, PlanState>();
  const attempts = new Map<
    string,
    { socket: WebSocket; target: string; attempt: string; previous: PlanState; ready: boolean }
  >();
  const planCancellations = { accepted: 0, rejected: 0 };
  const assigned = new Map<string, string>();
  let pairing = false;
  let allowComputer = false;
  const folders = new Map<string, { provider: string; name: string }[]>();
  const macs = new Map<string, string>();
  const replies = new Map<string, { captured: () => void; released: Promise<void> }>();
  /**
   * The model account: how it stands, and whether its own process has connected. Signed in,
   * unless a test says otherwise; with none, there is nothing to sign in to.
   */
  let account: { state: "signed_out" | "signed_in" | "ineligible"; started: boolean } | undefined =
    { state: "signed_in", started: true };
  let problems: StackProblem[] = [];
  let templates = [...TEMPLATES];
  /** What the live surfaces have heard and said. */
  const live = {
    opened: [] as { agent: string; instance: string; surface: string; mode: string }[],
    /** `terminal@1`: every event so far, its sockets, and what they sent. */
    terminal: {
      events: [] as Record<string, unknown>[],
      sockets: new Set<WebSocket>(),
      input: [] as Record<string, unknown>[],
      /** As many are running as may. */
      full: false,
      /** Its service has gone, as while it restarts: a socket to it is ended before it opens. */
      away: false,
    },
    /** `screen@1`: the sockets watching, and the latest frame with its size, which one that opens gets at once. */
    screen: {
      sockets: new Set<WebSocket>(),
      frame: undefined as { png: Buffer; width: number; height: number } | undefined,
    },
    /** `metrics@1`: the sockets watching, and the latest reading, which one that opens later gets at once. */
    load: { sockets: new Set<WebSocket>(), reading: undefined as string | undefined },
    /**
     * `presence@1`: the sockets watching, each with whose computer, and who is acting now, which each
     * gets as it opens: on every computer, unless one agent's says its own.
     */
    presence: {
      sockets: new Map<WebSocket, string>(),
      event: JSON.stringify({ type: "presence", acting: [] }),
      of: new Map<string, string>(),
    },
    /** `files@1`: the workspace's files by path, and every request made of it. */
    files: {
      held: new Map<string, { bytes: Buffer; modifiedAt: string }>(),
      asked: [] as Record<string, unknown>[],
      sockets: new Set<WebSocket>(),
      /** The workspace's own name, said with every folder's entries: none from an older service. */
      workspace: "Research" as string | undefined,
      /** What a walk for what changed comes to: its answer, none yet, or a refusal. */
      walks: "answered" as "answered" | "held" | "refused",
      /** The walks held, each to be answered when it is let go. */
      waiting: [] as (() => void)[],
      /** Whether a part of a file is given when it is asked for, or held until it is let go. */
      reads: "answered" as "answered" | "held",
      /** What a file brought in comes to: put there, or refused with these words. */
      writes: undefined as string | undefined,
      /** The parts held. */
      parts: [] as (() => void)[],
    },
    /** Browser sockets, each with the tab it is shown, and what the operating ones sent. */
    screens: new Map<WebSocket, { shown: number | null; chose: boolean }>(),
    input: [] as Record<string, unknown>[],
    /** The browser's tabs, shared by everyone. */
    tabs: [{ id: 1, url: "https://shop.example/checkout", title: "Checkout" }],
  };
  let units = UNITS;
  /** A unit's title, as what is offered now names it. */
  const offeredTitle = (id: string) => units.find((c) => c.id === id)?.title;
  /** The form a unit has now, as offered. */
  const formOf = (provider: string, id: string) =>
    units.find((u) => u.provider === provider && u.id === id)?.form;
  /** Why the Computer's connector refuses it now, in its words, if it does: this computer can't be had. */
  let computerWhy: string | undefined;
  /**
   * What management's own check refuses in a unit's answers, in its words: an answer for a field
   * the unit's form doesn't have, one a shown field offers no option for or can't give now, and a
   * shown secret it needs that isn't given. Then what the unit's own provider refuses: the
   * Computer's connector, while this computer can't be had.
   */
  const refusedIn = (
    provider: string,
    id: string,
    values: Record<string, unknown> = {},
    secrets: string[] = [],
  ) => {
    const form = formOf(provider, id);
    if (!form) return [];
    const shown = (field: (typeof form)[number], depth = 0): boolean => {
      if (!field.visible) return true;
      const { field: on, in: wanted } = field.visible;
      const other = form.find((f) => f.id === on);
      if (!other || depth > form.length || !shown(other, depth + 1)) return false;
      return [values[other.id] ?? other.default].flat().some((v) => wanted.includes(v as string));
    };
    const found: { field?: string; message: string }[] = Object.keys(values)
      .filter((key) => !form.some((field) => field.id === key))
      .map((key) => ({ field: key, message: `This unit has no field ${key}.` }));
    for (const field of form) {
      const value = values[field.id];
      if (!field.options || value === undefined || !shown(field)) continue;
      const offered = field.options.map((option) => option.value);
      if (![value].flat().every((one) => offered.includes(String(one))))
        found.push({ field: field.id, message: `${field.title} isn't one of its options.` });
      else
        for (const option of field.options)
          if (option.unavailable && [value].flat().some((one) => String(one) === option.value))
            found.push({ field: field.id, message: `${field.title}: ${option.unavailable}` });
    }
    for (const field of form)
      if (field.value === "secret" && field.required && shown(field) && !secrets.includes(field.id))
        found.push({ field: field.id, message: `${field.title} must be given.` });
    if (id === "computer" && computerWhy) found.push({ message: computerWhy });
    return found;
  };
  /** A stack's units as management checks them: each one's problems, with its place. */
  const stackRefused = (stack: unknown) =>
    (
      (
        stack as {
          units?: {
            provider: string;
            unit: string;
            values?: Record<string, unknown>;
            secrets?: Record<string, string>;
          }[];
        }
      )?.units ?? []
    ).flatMap((u, unit) =>
      refusedIn(u.provider, u.unit, u.values, Object.keys(u.secrets ?? {})).map((problem) => ({
        ...problem,
        unit,
      })),
    );

  const emit = (slot: string, event: string, payload: unknown) => {
    for (const s of subscribers)
      if (s.slot === slot && s.event === event)
        s.socket.send(JSON.stringify({ sub: s.sub, payload }));
  };
  const changed = () => emit("actors", "changed", {});
  const catalogChanged = () => emit("$catalog", "changed", {});
  const agentOf = (id: unknown): Agent => {
    const agent = agents.get(String(id));
    if (!agent) throw new Refusal("unknown", "No such agent.");
    return agent;
  };
  const entry = ({
    agent,
    name,
    status,
    provider,
    creatable,
    purpose,
    avatar,
    template,
  }: Agent) => ({
    agent,
    name,
    status,
    provider,
    creatable,
    ...(purpose ? { purpose } : {}),
    ...(avatar ? { avatar } : {}),
    ...(template ? { template } : {}),
  });
  const chatSlot = (agent: string) => `chat_${agent.replaceAll("-", "_")}`;
  /** The person's slots to an agent's Work: its `capability@1`, and its operation's `tools@1`. */
  const workSlot = (agent: string) => `work_${agent.replaceAll("-", "_")}`;
  const workToolsSlot = (agent: string) => `worktools_${agent.replaceAll("-", "_")}`;
  /** The person's slot to another capability an agent holds, by its place in the agent's list. */
  const heldSlot = (agent: string, n: number) => `held_${agent.replaceAll("-", "_")}_${n}`;
  const aboutSlot = (agent: string, n: number) => `about_${agent.replaceAll("-", "_")}_${n}`;
  /** The control log, newest first. */
  let changes: Change[] = [];
  /** What the `work` tool answers, as the assistant does: the latest of each, or a page of one. */
  const workCall = (agent: Agent, input: Record<string, unknown>) => {
    const refused = refusals.get("work.call");
    if (refused) {
      refusals.delete("work.call");
      throw refused;
    }
    const always = refusing.get("work.call");
    if (always) throw always;
    if (input.name !== "work") throw new Refusal("unknown", "There is no such tool.");
    const { work, before, limit } = (input.arguments ?? {}) as Record<string, unknown>;
    const works = agent.works ?? [];
    if (work === undefined) {
      // Six pieces at a time, those last active before `before` when it names one.
      const from = before === undefined ? 0 : works.findIndex((w) => w.id === before) + 1;
      if (from === 0 && before !== undefined)
        return { output: "There is no such piece of work.", failed: true };
      return {
        output: JSON.stringify({
          works: works.slice(from, from + 6).map((one) => ({
            ...one,
            entries: one.entries.slice(-3),
            more: one.entries.length > 3,
          })),
          more: works.length > from + 6,
          ...(from === 0 && agent.retrying ? { retrying: agent.retrying } : {}),
        }),
      };
    }
    const one = works.find((w) => w.id === work);
    if (!one) return { output: "There is no such piece of work.", failed: true };
    // Before an entry it doesn't have, it has none.
    const end =
      before === undefined ? one.entries.length : one.entries.findIndex((e) => e.id === before);
    if (end === -1) return { output: JSON.stringify({ work, entries: [], more: false }) };
    const most = typeof limit === "number" && Number.isInteger(limit) && limit > 0 ? limit : 20;
    const start = Math.max(0, end - Math.min(most, 20));
    return {
      output: JSON.stringify({ work, entries: one.entries.slice(start, end), more: start > 0 }),
    };
  };

  type Input = Record<string, never> & Record<string, unknown>;
  const executorOf = (input: Record<string, unknown>) => {
    const { executor, revision } = input.choice as { executor: string; revision: string };
    const request = (input.request ?? input) as Record<string, unknown>;
    const base = (request.stack as { base: { provider: string; creatable: string } } | undefined)
      ?.base;
    if (
      !offers().some(
        (offer) =>
          offer.choice.executor === executor &&
          offer.choice.revision === revision &&
          (!base || (offer.id === base.creatable && offer.provider === base.provider)),
      )
    )
      throw new Refusal("unavailable", "Provider unavailable.");
    return executor;
  };
  const management: Record<string, Record<string, (input: Input) => unknown>> = {
    creation: {
      catalog: () => ({ bases: offers() }),
      check: (input) => {
        executorOf(input);
        return { problems: [...problems, ...stackRefused(input.stack)] };
      },
      create: (input) => {
        const executor = executorOf(input);
        const request = input.request as unknown as Input;
        const made = management.agents?.create?.(request) as { agent: string };
        assigned.set(made.agent, executor);
        return made;
      },
    },
    agents: {
      creatable: () => ({ creatables }),
      providers: () => ({ providers: [{ provider: "bundled", name: "AgentOrg" }] }),
      list: () => ({ agents: [...agents.values()].map(entry) }),
      get: ({ agent: id }) => {
        const agent = agentOf(id);
        return {
          ...entry(agent),
          instructions: "Help.",
          skills: agent.skills,
          mcp: agent.mcp.map(({ slot, connection, instance }) => {
            const found = connections.get(connection) as Connection;
            return {
              slot,
              connection,
              origin: found.origin,
              status: found.status,
              ...(instance ? { instance } : {}),
            };
          }),
          units: agent.units ?? [],
          // Its Work, as an assistant holds it of itself: one view, reached through the person's
          // own two slots.
          capabilities: [
            {
              id: "work",
              title: "Activity",
              slots: ["work"],
              surfaces: [],
              views: [
                {
                  id: "activity",
                  place: "column",
                  kind: "activity",
                  operation: "work",
                  slot: "work",
                },
              ],
              person: {
                capability: workSlot(agent.agent),
                operations: { work: workToolsSlot(agent.agent) },
              },
            },
            ...(agent.held ?? []).map((held, n) => ({
              id: `held-${n}`,
              title: held.title,
              ...(held.from ? { from: held.from } : {}),
              slots: held.slots,
              surfaces: Array.from({ length: held.surfaces }, (_, i) => ({
                surface: `s${i}`,
                protocol: held.protocols?.[i] ?? `surface${i}@1`,
              })),
              views: held.views ?? [],
              person: {
                capability: heldSlot(agent.agent, n),
                operations: held.about ? { computer: aboutSlot(agent.agent, n) } : {},
              },
            })),
          ],
        };
      },
      units: () => ({
        bases: creatables.map((c) => ({ ...c, providerName: "AgentOrg" })),
        units,
      }),
      templates: () => ({ templates }),
      saveTemplate: (input) => {
        templates.push(input as unknown as Template);
        return {};
      },
      removeTemplate: ({ id }) => {
        templates = templates.filter((t) => t.id !== id);
        return {};
      },
      check: (input) => ({
        problems: [...problems, ...("stack" in input ? stackRefused(input.stack) : [])],
      }),
      // As management reads its log: newest first, those before `before`, `limit` of them.
      activity: ({ agent, before, limit = 50 }) => {
        const matching = changes.filter(
          (c) =>
            (!agent || c.target === agent || c.caller === agent) &&
            (before === undefined || c.seq < Number(before)),
        );
        return { entries: matching.slice(0, Number(limit)), more: matching.length > Number(limit) };
      },
      create: (input) => {
        // All or none, as management makes it: refused, nothing is made.
        const refused = stackRefused(input.stack);
        if (refused.length > 0)
          throw new Refusal("invalid", refused.map((problem) => problem.message).join(" "));
        const made = `a-${agents.size + 1}`;
        const { base, units, template } = input.stack as unknown as {
          template?: string;
          base: { provider: string; creatable: string };
          units: { provider: string; unit: string; values: Record<string, string | boolean> }[];
        };
        agents.set(made, {
          agent: made,
          name: String(input.name),
          status: { state: "starting" },
          provider: base.provider,
          creatable: base.creatable,
          skills:
            units.length > 0
              ? [{ name: "files", description: "Works with files", instance: "i-0" }]
              : [],
          mcp:
            units.length > 0 ? [{ slot: "computer", connection: "c-notes", instance: "i-0" }] : [],
          ...(input.purpose ? { purpose: String(input.purpose) } : {}),
          ...(input.avatar ? { avatar: String(input.avatar) } : {}),
          ...(template ? { template } : {}),
          units: units.map((u, i) => ({
            instance: `i-${i}`,
            provider: u.provider,
            unit: u.unit,
            title: UNITS.find((c) => c.id === u.unit)?.title ?? u.unit,
            values: u.values,
            needs: {},
            status: { state: "connected" as const },
          })),
          chat: { status: { state: "idle" }, messages: [] },
        });
        changed();
        return { agent: made };
      },
      start: ({ agent }) => {
        agentOf(agent).status = { state: "running" };
        changed();
        return {};
      },
      // Stopping the agent ends whatever it was doing.
      stop: ({ agent }) => {
        const stopped = agentOf(agent);
        stopped.status = { state: "stopped" };
        if (stopped.chat.status.state === "working") {
          stopped.chat.status = { state: "idle" };
          say(stopped, "status", stopped.chat.status);
        }
        changed();
        return {};
      },
      // A unit added to a living agent goes below those it has; one removed goes, as management does.
      addUnit: ({ agent, unit: given, at }) => {
        const unit = given as unknown as {
          provider: string;
          unit: string;
          values?: Record<string, string | number | boolean | string[]>;
          secrets?: Record<string, string>;
        };
        // As management does: what its check refuses, it refuses here, in the same words.
        const refused = refusedIn(
          unit.provider,
          unit.unit,
          unit.values,
          Object.keys(unit.secrets ?? {}),
        );
        if (refused.length > 0)
          throw new Refusal("invalid", refused.map((problem) => problem.message).join(" "));
        const held = agentOf(agent);
        const folder = folders.get(held.agent)?.find((one) => one.provider === unit.provider);
        if (unit.unit === "work-folder") {
          if (!folder || held.units?.some((one) => macs.has(one.provider)))
            throw new Refusal("forbidden", "The work folder is unavailable.");
          macs.set(folder.provider, folder.name);
        }
        const instance = `i-added-${++added}`;
        const title = UNITS.find((c) => c.id === unit.unit)?.title ?? offeredTitle(unit.unit);
        // At `at`, its place from the top, or below the rest.
        const units = [...(held.units ?? [])];
        units.splice(typeof at === "number" ? at : units.length, 0, {
          instance,
          provider: unit.provider,
          unit: unit.unit,
          title: folder ? "Agent work folder" : (title ?? unit.unit),
          values: unit.values ?? {},
          needs: {},
          status: { state: "connected" as const },
        });
        held.units = units;
        changed();
        return { instance };
      },
      removeUnit: ({ agent, instance }) => {
        const held = agentOf(agent);
        if (!held.units?.some((u) => u.instance === instance))
          throw new Refusal("unknown", `${agent} has no unit ${instance}.`);
        held.units = held.units.filter((u) => u.instance !== instance);
        changed();
        return {};
      },
      models: ({ agent }) => {
        const { model } = agentOf(agent);
        return { models, ...(model ? { current: model } : {}) };
      },
      setModel: ({ agent, model }) => {
        if (model) agentOf(agent).model = model;
        else delete agentOf(agent).model;
        return {};
      },
      expose: (input) => {
        const agent = agentOf(input.agent);
        if ("skill" in input) {
          agent.skills.push(skills.find((s) => s.name === input.skill) as (typeof skills)[number]);
          return {};
        }
        const slot = input.as ? String(input.as) : "generated_tools";
        agent.mcp.push({ slot, connection: String(input.connection) });
        return { slot };
      },
      unexpose: (input) => {
        const agent = agentOf(input.agent);
        if ("skill" in input) agent.skills = agent.skills.filter((s) => s.name !== input.skill);
        else agent.mcp = agent.mcp.filter((m) => m.slot !== input.slot);
        return {};
      },
      remove: ({ agent }) => {
        agents.delete(String(agent));
        changed();
        return {};
      },
    },
    connections: {
      providers: () => ({
        providers: [
          {
            provider: "local",
            name: "Local",
            // The two kinds' schemas as the built-in provider describes them.
            kinds: [
              {
                kind: "url",
                title: "A server at an address",
                params: {
                  type: "object",
                  properties: {
                    url: { type: "string", format: "uri", title: "Address" },
                    public: {
                      type: "boolean",
                      title: "Public addresses only",
                      description:
                        "It reaches only https servers on the public internet, never this machine or its network, and follows no redirect.",
                    },
                  },
                  required: ["url"],
                  additionalProperties: false,
                },
                secrets: {
                  type: "object",
                  properties: { token: { type: "string" } },
                  additionalProperties: false,
                },
              },
              {
                kind: "command",
                title: "A local server this machine starts",
                params: {
                  type: "object",
                  properties: {
                    command: { type: "string" },
                    args: { type: "array", items: { type: "string" } },
                    cwd: { type: "string" },
                  },
                  required: ["command"],
                  additionalProperties: false,
                },
                secrets: {
                  type: "object",
                  propertyNames: { type: "string" },
                  additionalProperties: { type: "string" },
                },
              },
            ],
          },
        ],
      }),
      remove: ({ connection }) => {
        connections.delete(String(connection));
        for (const agent of agents.values())
          agent.mcp = agent.mcp.filter((m) => m.connection !== connection);
        changed();
        return {};
      },
      get: ({ connection }) => {
        const found = connections.get(String(connection));
        if (!found) throw new Refusal("unknown", "No such connection.");
        return {
          connection: found.connection,
          name: found.name,
          origin: found.origin,
          status: found.status,
        };
      },
      create: (input) => {
        const connection = `c-new-${connections.size}`;
        const params = input.params as unknown as Record<string, unknown>;
        connections.set(connection, {
          connection,
          name: String(input.name),
          origin: {
            provider: String(input.provider),
            kind: String(input.kind),
            target: String(params.url ?? params.command),
            madeBy: PERSON,
            at: at(0),
          },
          status: { state: "connected", tools: [{ name: "search" }, { name: "fetch" }] },
        });
        changed();
        return { connection };
      },
      list: () => ({
        connections: [...connections.values()].map(({ connection, name, origin, status }) => ({
          connection,
          name,
          state: status.state,
          origin,
        })),
      }),
    },
    skills: {
      list: () => ({ skills }),
      remove: ({ name }) => {
        skills.splice(
          skills.findIndex((s) => s.name === name),
          1,
        );
        for (const agent of agents.values())
          agent.skills = agent.skills.filter((s) => s.name !== name);
        return {};
      },
      add: ({ path }) => {
        const name = String(path).split("/").at(-1) as string;
        const added = { name, description: "Writes a changelog" };
        skills.push(added);
        return added;
      },
    },
  };
  const INTERFACES: Record<string, Interface> = {
    agents: agentsInterface as unknown as Interface,
    creation: creationInterface as unknown as Interface,
    connections: connectionsInterface as unknown as Interface,
    skills: skillsInterface as unknown as Interface,
  };

  /** How many messages were sent, so each has its own id. */
  let sent = 0;
  /** A conversation as a list says it: who it is with, when it began, its latest message. */
  const conversationOf = (party: string, messages: Message[], problem?: Problem): Conversation => {
    const latest = messages.at(-1);
    return chatInterface.events.chat.payload.parse({
      with: party,
      at: messages[0]?.at ?? at(0),
      ...(latest
        ? {
            latest: {
              id: latest.id,
              at: latest.at,
              role: latest.role,
              text: latest.text.slice(0, LATEST_TEXT_MAX),
            },
          }
        : {}),
      ...(problem ? { problem } : {}),
    });
  };
  const entryOf = (agent: Agent) => conversationOf(PERSON, agent.chat.messages, agent.chat.problem);
  /**
   * One of the events of the person's conversation, as the real interface has it: a message and
   * its text name who it is with, and the status is the agent's.
   */
  const say = (agent: Agent, event: ChatEvent, payload: object = {}) =>
    emit(
      chatSlot(agent.agent),
      event,
      chatInterface.events[event].payload.parse(
        event === "chat"
          ? entryOf(agent)
          : event === "status"
            ? payload
            : { ...payload, with: PERSON },
      ),
    );

  const chatCall = (agent: Agent, method: string, input: Record<string, unknown>): unknown => {
    const refused = refusals.get(`chat.${method}`);
    if (refused) {
      refusals.delete(`chat.${method}`);
      throw refused;
    }
    // The status is the agent's: it names no chat.
    if (method === "state") return agent.chat.status;
    if (method === "list") {
      // The one last written in first, a page at a time.
      const lastOf = (messages: Message[]) => Date.parse(messages.at(-1)?.at ?? "") || 0;
      const all = [
        ...(agent.chat.messages.length > 0 ? [{ with: PERSON, ...agent.chat }] : []),
        ...(agent.others ?? []),
      ]
        .sort((a, b) => lastOf(b.messages) - lastOf(a.messages))
        .map((one) => conversationOf(one.with, one.messages, one.problem));
      const from = input.before ? all.findIndex((entry) => entry.with === input.before) + 1 : 0;
      const end = from + Number(input.limit ?? 50);
      return { conversations: all.slice(from, end), more: all.length > end };
    }
    if (method === "history") {
      // The person's own, or one with another party, which only the person may read. One not
      // begun has nothing in it.
      const party = input.with === undefined ? PERSON : String(input.with);
      const all =
        party === PERSON
          ? agent.chat.messages
          : (agent.others?.find((one) => one.with === party)?.messages ?? []);
      const end = input.before ? all.findIndex((m) => m.id === input.before) : all.length;
      const limit = Number(input.limit ?? 100);
      return { messages: all.slice(Math.max(0, end - limit), end), more: end > limit };
    }
    if (method === "send") {
      // In the person's conversation, which its first message begins.
      const record = agent.chat.messages;
      // A card's answer, sent alone: its words are the labels picked, as the service writes them,
      // with a line for each question, named by its header, where there are several.
      const answer = input.answer as Message["answer"];
      const card = answer && record.find((m) => m.id === answer.to)?.ask?.questions;
      const labels = (n: number) =>
        (answer?.picks[n] ?? []).map((i) => card?.[n]?.choices[i]?.label).join(", ");
      const message = {
        // Words, a picture, or both: a picture alone has none.
        ...text(
          `u${record.length}-${++sent}`,
          "user",
          card && answer
            ? card.length === 1
              ? labels(0)
              : card.map((question, n) => `${question.header}: ${labels(n)}`).join("\n")
            : String(input.text ?? ""),
          0,
        ),
        ...(Array.isArray(input.images) && input.images.length > 0
          ? { images: input.images as Message["images"] }
          : {}),
        ...(answer ? { answer } : {}),
      };
      record.push(message);
      // The status is said when it changes: an agent already at work says nothing more.
      const idle = agent.chat.status.state === "idle";
      agent.chat.status = { state: "working" };
      const said = () => {
        say(agent, "chat");
        say(agent, "message", message);
        if (idle) say(agent, "status", agent.chat.status);
      };
      // A real agent says these before it answers the call. A test may hold them back.
      if (sendsHeld) void sendsHeld.then(said);
      else said();
      return { messageId: message.id };
    }
    throw new Refusal("invalid", `chat has no method ${method} here.`);
  };

  /**
   * What an agent holds that is marked `person: false` loses the person's slots, as a capability
   * with no part outside the agent comes: after the answer is read, since today's contract still
   * requires them.
   */
  const unreached = (answer: unknown, agent: Agent) => {
    const { capabilities = [] } = answer as { capabilities?: { id: string; person?: unknown }[] };
    for (const capability of capabilities) {
      const n = capability.id.startsWith("held-") ? Number(capability.id.slice(5)) : -1;
      if (agent.held?.[n]?.person === false) delete capability.person;
    }
  };

  const person = (
    socket: WebSocket,
    slot: string,
    method: string,
    input: Record<string, unknown>,
  ): unknown => {
    if (slot === "$catalog" && method === "units") {
      const agent = agentOf(input.agent);
      const choices = folders.get(agent.agent) ?? [];
      const held = agent.units?.find((one) => macs.has(one.provider));
      if (!held) return { folders: choices };
      return {
        folders: [],
        held: {
          instance: held.instance,
          name: macs.get(held.provider),
          available: choices.some((one) => one.provider === held.provider),
        },
      };
    }
    if (slot === "$devices" && pairing) {
      if (method === "list") return { devices: [], ...(allowComputer ? { computer: true } : {}) };
      if (
        method === "invite" &&
        (["desktop", "frontend", "provider"].includes(String(input.role)) ||
          (allowComputer && input.role === "desktop-computer"))
      )
        return { origin: "Coordinator preview", code: "••••" };
    }
    if (slot === "$plan") {
      const agent = "agent" in input;
      const keys = [agent ? "agent" : "choice"];
      if (method === "cancel") keys.push("attempt");
      if (Object.keys(input).length !== keys.length || !keys.every((k) => k in input))
        throw new Refusal("invalid", "One target required.");
      if (agent && typeof input.agent !== "string") throw new Refusal("invalid", "Invalid agent.");
      if (!agent) {
        const choice = input.choice;
        if (
          !choice ||
          typeof choice !== "object" ||
          Object.keys(choice).length !== 2 ||
          !("executor" in choice && "revision" in choice)
        )
          throw new Refusal("invalid", "Invalid choice.");
      }
      const executor = agent ? assigned.get(String(input.agent)) : executorOf(input);
      const state = executor && plans.get(executor);
      if (!executor || !state || !executors.some((e) => e.executor === executor)) {
        if (method === "status") return { state: "unsupported" };
        throw new Refusal("unavailable", "No plan.");
      }
      const target = JSON.stringify(agent ? { agent: input.agent } : { choice: input.choice });
      const current = attempts.get(executor);
      const own =
        current?.ready && current.socket === socket && current.target === target
          ? current
          : undefined;
      if (method === "status")
        return state === "pending" && own ? { state, attempt: own.attempt } : { state };
      if (method === "start" && state !== "signed_in" && state !== "pending") {
        const attempt = randomUUID();
        const delayed = replies.get("$plan.start");
        const next = { socket, target, attempt, previous: state, ready: !delayed };
        attempts.set(executor, next);
        // An early provider event exposes pending before the Gateway can bind the attempt.
        if (delayed)
          void delayed.released.then(() => {
            next.ready = true;
          });
        plans.set(executor, "pending");
        catalogChanged();
        // The Gateway keeps the provider's start result on the calling connection.
        return {};
      }
      if (method === "cancel") {
        if (state !== "pending" || !own || own.attempt !== input.attempt) {
          planCancellations.rejected++;
          throw new Refusal("unavailable", "Sign-in changed.");
        }
        planCancellations.accepted++;
        attempts.delete(executor);
        plans.set(executor, own.previous);
        catalogChanged();
        return {};
      }
      if (method === "logout" && state === "signed_in") {
        plans.set(executor, "signed_out");
        catalogChanged();
        return { revoked: true };
      }
      throw new Refusal("invalid", "Unavailable action.");
    }
    if (management[slot]) {
      const iface = INTERFACES[slot] as Interface;
      const spec = iface.methods[method] as Spec;
      const parsed = spec.input.parse(input) as Input;
      const run = management[slot]?.[method];
      if (!run) throw new Refusal("invalid", `${slot}.${method} isn't scripted.`);
      const refused = refusals.get(`${slot}.${method}`);
      if (refused) {
        refusals.delete(`${slot}.${method}`);
        throw refused;
      }
      const always = refusing.get(`${slot}.${method}`);
      if (always) throw always;
      const answer = spec.output.parse(run(parsed));
      if (slot === "agents" && method === "get") unreached(answer, agentOf(String(parsed.agent)));
      return answer;
    }
    if (slot.startsWith("chat_")) {
      const agent = agentOf(slot.slice(5).replaceAll("_", "-"));
      // A stopped agent stays connected: its chats are listed and read, and it takes no turn.
      if (agent.status.state === "stopped") {
        if (method === "send") throw new Refusal("busy", "It is stopped. Start it to go on.");
      } else if (agent.status.state !== "running") {
        const error = new Refusal("not_connected", "Not running.");
        error.name = "NotConnected";
        throw error;
      }
      const spec = (chatInterface as unknown as Interface).methods[method] as Spec;
      // What `history` answers keeps each message's `progress` through this parse: the contract has it.
      return spec.output.parse(
        chatCall(agent, method, spec.input.parse(input) as Record<string, unknown>),
      );
    }
    if (slot.startsWith("worktools_")) {
      const agent = agentOf(slot.slice(10).replaceAll("_", "-"));
      if (method !== "call") throw new Refusal("invalid", `tools has no method ${method} here.`);
      return workCall(agent, input);
    }
    if (slot.startsWith("about_")) {
      const [, id, n] = /^about_(.+)_(\d+)$/.exec(slot) ?? [];
      const held = agentOf(String(id).replaceAll("_", "-")).held?.[Number(n)];
      if (!held?.about || method !== "call") throw new Refusal("invalid", "No such tool here.");
      if (held.state === "down") throw new Refusal("not_connected", "It can't be reached.");
      return { output: JSON.stringify({ rows: held.about }) };
    }
    if (slot.startsWith("held_")) {
      const [, id, n] = /^held_(.+)_(\d+)$/.exec(slot) ?? [];
      const held = agentOf(String(id).replaceAll("_", "-")).held?.[Number(n)];
      if (!held || method !== "state")
        throw new Refusal("invalid", `capability has no ${method} here.`);
      return {
        state: held.state,
        ...(held.detail ? { detail: held.detail } : {}),
        surfaces: [],
        ...(held.ways ? { ways: held.ways } : {}),
      };
    }
    if (slot.startsWith("work_")) {
      agentOf(slot.slice(5).replaceAll("_", "-"));
      if (method !== "state") throw new Refusal("invalid", `capability has no ${method} here.`);
      return { state: "connected", surfaces: [] };
    }
    if (slot === "bindings") {
      const bound = (slot: string, provider: string, exported: string, iface: string) => ({
        consumer: PERSON,
        slot,
        provider,
        export: exported,
        interface: iface,
        madeBy: "management",
        at: at(60),
        exposed: true,
      });
      return hubBindings.methods.list.output.parse({
        bindings: [
          // The model account, where there is one to sign in to.
          ...(account ? [bound("login", "p-chatgpt", "login", "account.login@1")] : []),
          ...[...agents.values()].map(({ agent }) =>
            bound(chatSlot(agent), agent, "chat", "chat@1"),
          ),
        ],
      });
    }
    if (slot === "login") {
      const refused = refusals.get(`login.${method}`);
      if (refused) {
        refusals.delete(`login.${method}`);
        throw refused;
      }
      // Unbound, or its process not connected, it can't be asked anything.
      if (!account?.started) {
        const error = new Refusal("not_connected", "Not running.");
        error.name = "NotConnected";
        throw error;
      }
      if (method === "logout") return { revoked: true };
      if (method === "start") return { authorizeUrl };
      return account.state === "signed_in"
        ? { state: "signed_in", account: { email: "sam@example.com", plan: "Plus" } }
        : { state: account.state };
    }
    // The model account's own process, which the person's `login` slot is bound to.
    if (slot === "actors") return { connected: account?.started ?? true };
    if (slot === "store") {
      // A refusal of the store is of one key: `store.get.<key>`.
      const refused = refusals.get(`store.${method}.${String(input.key)}`);
      if (refused) {
        refusals.delete(`store.${method}.${String(input.key)}`);
        throw refused;
      }
      if (method === "get")
        return notes.has(String(input.key)) ? { value: notes.get(String(input.key)) } : {};
      notes.set(String(input.key), input.value);
      return {};
    }
    throw new Refusal("invalid", `The stand-in has no ${slot}.${method}.`);
  };

  const server = createServer((request, response) => {
    const path = new URL(request.url ?? "/", "http://x").pathname;
    try {
      const file = path === "/" ? "index.html" : path.slice(1);
      const body = readFileSync(new URL(file, DIST));
      response.writeHead(200, { "content-type": TYPES[extname(file)] ?? "text/plain" });
      response.end(body);
    } catch {
      response.writeHead(404).end();
    }
  });
  const sockets = new WebSocketServer({ noServer: true });
  const lives = new WebSocketServer({ noServer: true });
  server.on("upgrade", (request, socket, head) => {
    const { pathname } = new URL(request.url ?? "/", "http://stand-in");
    const to = pathname === "/api" ? sockets : pathname === "/live" ? lives : undefined;
    if (!to) return socket.destroy();
    to.handleUpgrade(request, socket, head, (ws) => to.emit("connection", ws, request));
  });
  lives.on("connection", (socket: WebSocket, request: { url?: string }) => {
    const query = new URL(request.url ?? "/", "http://stand-in").searchParams;
    const target = {
      agent: query.get("agent") ?? "",
      instance: query.get("instance") ?? "",
      surface: query.get("surface") ?? "",
      mode: query.get("mode") ?? "",
    };
    socket.once("message", (data) => {
      const hello = JSON.parse(String(data)) as { op?: string; session?: string };
      if (hello.op !== "hello" || hello.session !== SESSION)
        return socket.close(4401, "Sign in again");
      const unit = agents.get(target.agent)?.units?.find((u) => u.instance === target.instance);
      const surface = unit?.status.surfaces?.find((one) => one.surface === target.surface);
      if (!surface) return socket.close(4404, "No such surface.");
      live.opened.push(target);
      if (surface.protocol === "terminal@1" && live.terminal.away) return socket.terminate();
      socket.send(JSON.stringify({ op: "live", protocol: surface.protocol }));
      if (surface.protocol === "screencast@1") screencast(socket, target.mode);
      if (surface.protocol === "terminal@1") terminalSocket(socket, target.mode);
      if (surface.protocol === "files@1") filesSocket(socket);
      if (surface.protocol === "screen@1") {
        live.screen.sockets.add(socket);
        socket.on("close", () => live.screen.sockets.delete(socket));
        const { frame } = live.screen;
        if (frame) {
          socket.send(JSON.stringify({ type: "size", width: frame.width, height: frame.height }));
          socket.send(frame.png);
        }
      }
      if (surface.protocol === "metrics@1") {
        live.load.sockets.add(socket);
        socket.on("close", () => live.load.sockets.delete(socket));
        if (live.load.reading) socket.send(live.load.reading);
      }
      if (surface.protocol === "presence@1") {
        live.presence.sockets.set(socket, target.agent);
        socket.on("close", () => live.presence.sockets.delete(socket));
        socket.send(live.presence.of.get(target.agent) ?? live.presence.event);
      }
    });
  });
  /** A `files@1` socket: each request answered by its id, a file's bytes right after their answer. */
  const filesSocket = (socket: WebSocket) => {
    const { held, asked, sockets } = live.files;
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    /** The write whose bytes are the next binary message, and the parts of the file so far. */
    let writing: { id: string; path: string; length: number; last: boolean } | undefined;
    let parts: Buffer[] = [];
    socket.on("message", (data: Buffer, binary: boolean) => {
      if (binary) {
        // A write's bytes are exactly as many as it said, right after it.
        if (!writing || data.length !== writing.length) return socket.close(1003, "No write.");
        const { id, path, last } = writing;
        writing = undefined;
        parts.push(data);
        if (!last) return;
        if (live.files.writes)
          return socket.send(JSON.stringify({ type: "refused", id, message: live.files.writes }));
        const bytes = Buffer.concat(parts);
        held.set(path, { bytes, modifiedAt: new Date().toISOString() });
        return socket.send(JSON.stringify({ type: "written", id, path, size: bytes.length }));
      }
      if (writing) return socket.close(1003, "A write's bytes follow it.");
      const request = JSON.parse(String(data)) as Record<string, unknown> & { id: string };
      asked.push(request);
      const send = (answer: Record<string, unknown>) =>
        socket.send(JSON.stringify({ id: request.id, ...answer }));
      const path = String(request.path ?? "");
      if (request.type === "list") {
        const within = path ? `${path}/` : "";
        const entries = new Map<string, Record<string, unknown>>();
        for (const [at, file] of held) {
          if (!at.startsWith(within)) continue;
          const [name, ...deeper] = at.slice(within.length).split("/") as [string, ...string[]];
          entries.set(
            name,
            deeper.length > 0
              ? { name, kind: "folder", size: 0, modifiedAt: file.modifiedAt }
              : { name, kind: "file", size: file.bytes.length, modifiedAt: file.modifiedAt },
          );
        }
        const kinds = ["folder", "file"];
        return send({
          type: "entries",
          path: path || ".",
          ...(live.files.workspace === undefined ? {} : { workspace: live.files.workspace }),
          entries: [...entries.values()].sort(
            (a, b) =>
              kinds.indexOf(String(a.kind)) - kinds.indexOf(String(b.kind)) ||
              String(a.name).localeCompare(String(b.name)),
          ),
          more: false,
        });
      }
      if (request.type === "changed") {
        const since = Date.parse(String(request.since));
        if (Number.isNaN(since)) return send({ type: "refused", message: "That isn't a time." });
        if (live.files.walks === "refused")
          return send({ type: "refused", message: "The walk took too long." });
        // What changed is what it is when the walk ends.
        const answer = () => {
          const changes = [...held]
            .filter(([, file]) => Date.parse(file.modifiedAt) > since)
            .map(([at, file]) => ({
              path: at,
              size: file.bytes.length,
              modifiedAt: file.modifiedAt,
            }))
            .sort((a, b) => Date.parse(b.modifiedAt) - Date.parse(a.modifiedAt));
          if (socket.readyState === socket.OPEN)
            send({ type: "changes", since: request.since, changes, more: false });
        };
        return live.files.walks === "held" ? void live.files.waiting.push(answer) : answer();
      }
      if (request.type === "read") {
        const file = held.get(path);
        if (!file) return send({ type: "refused", message: `There's no file at ${path}.` });
        const offset = Number(request.offset);
        const bytes = file.bytes.subarray(offset, offset + Number(request.length));
        const answer = () => {
          if (socket.readyState !== socket.OPEN) return;
          send({
            type: "data",
            path,
            offset,
            length: bytes.length,
            size: file.bytes.length,
            modifiedAt: file.modifiedAt,
          });
          socket.send(bytes);
        };
        return live.files.reads === "held" ? void live.files.parts.push(answer) : answer();
      }
      if (request.type === "write") {
        if (request.offset === 0) parts = [];
        writing = {
          id: request.id,
          path,
          length: Number(request.length),
          last: request.last === true,
        };
      }
    });
  };
  /** A `terminal@1` event, to every socket and to those that come later. */
  const terminal = (event: Record<string, unknown>) => {
    live.terminal.events.push(event);
    for (const ws of live.terminal.sockets) ws.send(JSON.stringify(event));
  };
  const terminalSocket = (socket: WebSocket, mode: string) => {
    const { events } = live.terminal;
    for (const event of events) socket.send(JSON.stringify(event));
    live.terminal.sockets.add(socket);
    socket.on("close", () => live.terminal.sockets.delete(socket));
    socket.on("message", (data) => {
      const input = JSON.parse(String(data)) as Record<string, unknown>;
      live.terminal.input.push(input);
      // Watchers' input is dropped, as the service drops it.
      if (mode !== "operate") return;
      const at = new Date().toISOString();
      const refuse = (message: string) => socket.send(JSON.stringify({ type: "refused", message }));
      if (input.type === "open") {
        if (live.terminal.full)
          return refuse("64 terminals are running, which is the most at once.");
        const id = `p${events.filter((e) => e.type === "start").length + 1}`;
        terminal({ type: "start", id, by: "person", cmd: "zsh", workdir: "/work", tty: true, at });
        return terminal({ type: "output", id, text: "work $ " });
      }
      const started = events.find((e) => e.type === "start" && e.id === input.id);
      if (!started) return refuse("That terminal isn't there.");
      if (events.some((e) => e.type === "exit" && e.id === input.id))
        return refuse("That terminal has ended.");
      if (input.type === "resize" && !started.tty) return refuse("A command has no size.");
      // A shell echoes what's typed; a command, on pipes, doesn't.
      if (input.type === "input" && started.tty)
        terminal({
          type: "output",
          id: input.id,
          text: String(input.text).replaceAll("\r", "\r\nwork $ "),
        });
    });
  };
  /** The tabs, to one browser socket or to all, each told which one it is shown. */
  const tabs = (only?: WebSocket) => {
    for (const [ws, viewer] of live.screens)
      if (!only || ws === only)
        ws.send(JSON.stringify({ type: "tabs", tabs: live.tabs, shown: viewer.shown }));
  };
  /** The newest tab's id: one is never given twice. */
  let lastTab = 1;
  /** A tab opens: sockets that haven't picked one are shown it, as the service follows the work. */
  const tabOpened = (tab: (typeof live.tabs)[number], by?: WebSocket) => {
    live.tabs.push(tab);
    lastTab = Math.max(lastTab, tab.id);
    // Shown to whoever opened it, and to those who picked none or are shown none.
    for (const [ws, viewer] of live.screens)
      if (ws === by || !viewer.chose || viewer.shown === null) {
        viewer.shown = tab.id;
        ws.send(JPEG);
      }
    tabs();
  };
  const screencast = (socket: WebSocket, mode: string) => {
    const viewer = { shown: live.tabs.at(-1)?.id ?? null, chose: false };
    live.screens.set(socket, viewer);
    tabs(socket);
    socket.send(JSON.stringify({ type: "viewport", width: 800, height: 500 }));
    socket.send(JPEG);
    socket.on("message", (data) => {
      // Watchers' input is dropped, as the service drops it.
      if (mode !== "operate") return;
      const input = JSON.parse(String(data)) as Record<string, unknown>;
      live.input.push(input);
      if (input.type !== "tab") return;
      // Showing or opening a tab makes the socket's page its own from then on.
      if (input.action === "open") {
        viewer.chose = true;
        const url = typeof input.url === "string" ? input.url : "about:blank";
        return tabOpened({ id: lastTab + 1, url, title: "" }, socket);
      }
      if (!live.tabs.some((t) => t.id === input.id)) return;
      if (input.action === "close") {
        // A closed tab's sockets are shown the newest that is left, or none.
        live.tabs = live.tabs.filter((t) => t.id !== input.id);
        for (const [ws, other] of live.screens)
          if (other.shown === input.id) {
            other.shown = live.tabs.at(-1)?.id ?? null;
            // The page now shown comes with its picture.
            if (other.shown !== null) ws.send(JPEG);
          }
        return tabs();
      }
      if (input.action !== "show") return;
      viewer.chose = true;
      viewer.shown = Number(input.id);
      tabs();
    });
    socket.on("close", () => live.screens.delete(socket));
  };
  /** While on, a page's connection is closed as it comes, as when the gateway is away. */
  let away = false;
  /** How long a connection waits to be closed while away: none, or a slow network's while. */
  let awayAfterMs = 0;
  /** Every connection a page has tried, refused or not. */
  let tried = 0;
  sockets.on("connection", (socket) => {
    tried++;
    if (away) {
      if (!awayAfterMs) return socket.close(1013, "Away");
      const close = setTimeout(() => socket.close(1013, "Away"), awayAfterMs);
      return void socket.on("close", () => clearTimeout(close));
    }
    socket.on("message", (data) => {
      const message = JSON.parse(String(data));
      if (message.op === "hello") return socket.send(JSON.stringify({ op: "hello" }));
      if (message.op === "subscribe") {
        subscribers.add({ socket, sub: message.sub, slot: message.slot, event: message.event });
        if (message.slot === "$catalog" && message.event === "changed")
          socket.send(JSON.stringify({ sub: message.sub, payload: {} }));
        return;
      }
      if (message.op === "unsubscribe") {
        for (const s of subscribers)
          if (s.socket === socket && s.sub === message.sub) subscribers.delete(s);
        return;
      }
      if (message.op !== "call") return;
      const input = (message.input ?? {}) as Record<string, unknown>;
      // Never put a cancellation operation in call records or assertion output.
      const recorded = { ...input };
      if (message.slot === "$plan") delete recorded.attempt;
      calls.push({ slot: message.slot, method: message.method, input: recorded });
      const answer = () => {
        try {
          const result = person(socket, message.slot, message.method, input);
          const reply = replies.get(`${message.slot}.${message.method}`);
          const send = () => {
            if (socket.readyState === 1) socket.send(JSON.stringify({ id: message.id, result }));
          };
          if (reply) {
            replies.delete(`${message.slot}.${message.method}`);
            reply.captured();
            void reply.released.then(send);
          } else send();
        } catch (error) {
          const refusal = error as Refusal;
          socket.send(
            JSON.stringify({
              id: message.id,
              error: {
                name: refusal.name,
                code: refusal.code ?? "failed",
                message: refusal.message,
              },
            }),
          );
        }
      };
      const slot = message.slot.startsWith("chat_")
        ? "chat"
        : message.slot.startsWith("worktools_")
          ? "work"
          : message.slot;
      const held = holds.get(`${slot}.${message.method}`);
      if (held) void held.then(answer);
      else answer();
    });
    socket.on("close", () => {
      for (const s of subscribers) if (s.socket === socket) subscribers.delete(s);
      for (const [executor, task] of attempts)
        if (task.socket === socket) attempts.delete(executor);
    });
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  return {
    url,
    agents,
    connections,
    calls,
    /** The models it offers, which a test may change. */
    models,
    /** What an agent holds besides its Work comes to be this, and each says how it stands now. */
    setHeld(agent: string, held: Held[]) {
      agentOf(agent).held = held;
      changed();
      for (const [n] of held.entries()) emit(heldSlot(agent, n), "changed", {});
    },
    /**
     * What an agent holds comes to be this, said only by each capability, as its provider says
     * it: the agents aren't said to have changed.
     */
    heldSays(agent: string, held: Held[]) {
      agentOf(agent).held = held;
      for (const [n] of held.entries()) emit(heldSlot(agent, n), "changed", {});
    },
    /** The control log comes to have this change, newest first. */
    logChange(change: Omit<Change, "seq">) {
      changes = [{ ...change, seq: changes.length + 1 }, ...changes];
    },
    /** An agent's pieces of work come to be these, and its Work says its view changed. */
    setWorks(agent: string, works: Work[]) {
      agentOf(agent).works = works;
      emit(workSlot(agent), "changed", { view: "activity" });
    },
    /**
     * What became of a message in the person's conversation, as the service says it: kept with the
     * message, for a page opened late, and said as the conversation's `progress` event.
     */
    progress(agent: string, id: string, progress: NonNullable<Message["progress"]>) {
      const held = agentOf(agent);
      const message = held.chat.messages.find((m) => m.id === id);
      if (message) message.progress = progress;
      say(held, "progress", { id, ...progress });
    },
    /** An agent's own model request comes to be tried again, or not, and its Work says so. */
    setRetrying(agent: string, retrying?: Work["retrying"]) {
      const one = agentOf(agent);
      if (retrying) one.retrying = retrying;
      else delete one.retrying;
      emit(workSlot(agent), "changed", { view: "activity" });
    },
    /** A unit comes to be offered too, below those offered. */
    offerUnit(unit: Units["units"][number]) {
      units = [...units, unit];
    },
    /** Publish a change independently of actors, including on delayed discovery. */
    setExecutors(next: typeof executors) {
      for (const { executor, revision } of executors) {
        if (!next.some((e) => e.executor === executor && e.revision === revision))
          attempts.delete(executor);
      }
      executors = next;
      catalogChanged();
    },
    planCancellations,
    setPlan(executor: string, state: PlanState) {
      attempts.delete(executor);
      plans.set(executor, state);
      catalogChanged();
    },
    enablePairing(options?: { computer?: boolean }) {
      pairing = true;
      allowComputer = options?.computer === true;
    },
    setFolders(agent: string, choices: { provider: string; name: string }[]) {
      folders.set(agent, choices);
      catalogChanged();
    },
    /** Hold just the next already-computed reply and let later reads pass it. */
    holdReply(name: string) {
      let release = () => {};
      let captured = () => {};
      const ready = new Promise<void>((done) => (captured = done));
      const released = new Promise<void>((done) => (release = done));
      replies.set(name, { captured, released });
      return { ready, release };
    },
    /** What an agent can be built from comes to be this: its bases, units and templates. */
    setCatalog(next: { bases: Creatable[]; units: Units["units"]; templates: Template[] }) {
      creatables = next.bases;
      units = next.units;
      templates = [...next.templates];
      catalogChanged();
    },
    /** Nothing is listed: no templates, no skills, no connections. */
    emptyLists() {
      templates = [];
      skills.splice(0);
      connections.clear();
    },
    /** A unit's form changes, as when what it depends on appears. */
    changeForm(id: string, change: (field: Units["units"][number]["form"][number]) => void) {
      units = structuredClone(units);
      for (const field of units.find((u) => u.id === id)?.form ?? []) change(field);
    },
    /** A unit comes to say this of itself, as its provider says it. */
    describeUnit(id: string, description: string) {
      units = structuredClone(units);
      const unit = units.find((u) => u.id === id);
      if (unit) unit.description = description;
    },
    /**
     * The Computer unit states this computer, as its connector does where nothing that makes
     * computers is there: this line, and its own four questions. A part that can't be had now is
     * never shown, by a condition on itself, so a value for it is dropped; the line says why.
     * The real connector never states this computer while it keeps a made computer: while any
     * computer it keeps was made, or an agent's made one was removed, it gives the whole form,
     * which asks which computer. So no state here turns a made container into the whole machine.
     */
    stateComputer(line: string, off?: "screen" | "ownBrowser") {
      units = units.map((unit) =>
        unit.id !== "computer"
          ? unit
          : {
              ...unit,
              description: line,
              form: STATED.map((field) =>
                field.id === off ? { ...field, visible: { field: field.id, in: ["on"] } } : field,
              ),
            },
      );
    },
    /**
     * The Computer unit asks which computer, as its connector does where one can be made; with
     * `screenOff`, your screen is greyed with that reason.
     */
    askComputer(screenOff?: string) {
      const form = WHOLE.map((field) =>
        field.id === "screen" && screenOff
          ? {
              ...field,
              options: field.options?.map((option) =>
                option.value === "on" ? { ...option, unavailable: screenOff } : option,
              ),
            }
          : field,
      );
      units = units.map((unit) => (unit.id !== "computer" ? unit : { ...unit, form }));
    },
    /**
     * The Computer's connector refuses it with these words, as it does while this computer can't
     * be had, in its check and when it is added; none, and it doesn't.
     */
    computerRefuses(why?: string) {
      computerWhy = why;
    },
    /** A template comes to be kept, as it was saved, whatever its units ask now. */
    addTemplate(template: Template) {
      templates.push(structuredClone(template));
    },
    live,
    terminal,
    /** A `screencast@1` event, to every browser socket. */
    screen(event: Record<string, unknown>) {
      for (const [ws] of live.screens) ws.send(JSON.stringify(event));
    },
    /** The model account comes to stand this way, as its events say it. */
    /** Where a sign-in sends the browser: ChatGPT's page, or, to test the check, somewhere else. */
    authorizeAt(url: string) {
      authorizeUrl = url;
    },
    setAccount(state: "signed_out" | "signed_in" | "ineligible" | "none", started = true) {
      const was = account?.state;
      account = state === "none" ? undefined : { state, started };
      // Its event says only that where it stands changed.
      if (was !== account?.state) emit("login", "changed", {});
      changed();
    },
    /** Every tab's AgentOrg sign-in ends, as when its session is revoked. */
    endSessions() {
      for (const socket of sockets.clients) socket.close(4401, "Sign in again");
    },
    /**
     * The gateway goes away, and every page's connection with it, until it is back. While away, a
     * connection tried is closed after `afterMs`, as over a slow network, or at once.
     */
    goAway(gone = true, afterMs = 0) {
      away = gone;
      awayAfterMs = afterMs;
      if (gone) for (const socket of sockets.clients) socket.close(1013, "Away");
    },
    /** How many connections pages have tried, refused or not. */
    tries: () => tried,
    /** The walks held are answered, and those to come are too. */
    endWalks() {
      live.files.walks = "answered";
      for (const answer of live.files.waiting.splice(0)) answer();
    },
    /** The parts of files held are given, and those to come are too. */
    endReads() {
      live.files.reads = "answered";
      for (const answer of live.files.parts.splice(0)) answer();
    },
    /** A file in the workspace, last changed so many minutes ago. */
    putFile(path: string, content: string | Buffer, minutesAgo = 0) {
      live.files.held.set(path, {
        bytes: Buffer.from(content),
        modifiedAt: new Date(Date.now() - minutesAgo * 60_000).toISOString(),
      });
    },
    /**
     * Who is acting now, the most recent first, as `presence@1` says it: on every computer, or on
     * one agent's, to every socket watching it and to those that come later.
     */
    presence(
      acting: { who: "person" | "agent"; name?: string; capability: string; terminal?: string }[],
      agent?: string,
    ) {
      const event = JSON.stringify({
        type: "presence",
        acting: acting.map((one) => ({ ...one, at: new Date().toISOString() })),
      });
      if (agent) live.presence.of.set(agent, event);
      else {
        live.presence.event = event;
        live.presence.of.clear();
      }
      for (const [ws, whose] of live.presence.sockets)
        if (!agent || whose === agent) ws.send(event);
    },
    /** The screen comes to show this PNG, as `screen@1` sends it: its size, then the frame. */
    screenFrame(png: Buffer, width: number, height: number) {
      live.screen.frame = { png, width, height };
      for (const ws of live.screen.sockets) {
        ws.send(JSON.stringify({ type: "size", width, height }));
        ws.send(png);
      }
    },
    /** A `metrics@1` reading, to every socket watching and to those that come later. */
    reading(reading: Record<string, unknown>) {
      live.load.reading = JSON.stringify({ type: "reading", scope: "machine", ...reading });
      for (const ws of live.load.sockets) ws.send(live.load.reading);
    },
    /** The agent opens a tab. */
    tabOpens: (tab: (typeof live.tabs)[number]) => tabOpened(tab),
    /** What `agents.check` finds wrong from now on. */
    findProblems: (found: StackProblem[]) => {
      problems = found;
    },
    /** Calls of `slot.method` aren't answered until what this returns is called. */
    hold(name: string): () => void {
      let release = () => {};
      holds.set(name, new Promise<void>((done) => (release = done)));
      return () => {
        holds.delete(name);
        release();
      };
    },
    /** The next call of `slot.method` is refused. */
    refuseNext: (name: string, code: string, reason: string) =>
      refusals.set(name, new Refusal(code, reason)),
    /** Every call of `slot.method` is refused, as by a service that is down, until answered again. */
    refuseEvery: (name: string, code: string, reason: string) =>
      refusing.set(name, new Refusal(code, reason)),
    answerAgain: (name: string) => refusing.delete(name),
    /** No agent has a chat. */
    noChats() {
      for (const agent of agents.values()) {
        agent.chat = { status: agent.chat.status, messages: [] };
        agent.others = [];
      }
    },
    /** Whether an agent works, as its event says it and `state` will. */
    setChatStatus(agent: string, status: Status) {
      agentOf(agent).chat.status = chatInterface.methods.state.output.parse(status);
      say(agentOf(agent), "status", status);
    },
    /**
     * An agent's chat got no answer, as the service says it: its entry with the problem, then the
     * agent idle. Its next reply ends the problem.
     */
    failChat(agent: string, problem: Problem) {
      const failed = agentOf(agent);
      failed.chat.problem = problem;
      say(failed, "chat");
      if (failed.chat.status.state === "idle") return;
      failed.chat.status = { state: "idle" };
      say(failed, "status", failed.chat.status);
    },
    /** What the record says of each message sent waits until what this returns is called. */
    holdSends(): () => void {
      let release = () => {};
      sendsHeld = new Promise<void>((done) => (release = done));
      return () => {
        sendsHeld = undefined;
        release();
      };
    },
    /**
     * A message in the agent's conversation with another party, as the service tells the person:
     * the conversation as it now is, then the message. Its first message begins it.
     */
    sayWith(agent: string, party: string, message: Message) {
      const held = agentOf(agent);
      let other = held.others?.find((one) => one.with === party);
      if (!other) {
        other = { with: party, messages: [] };
        held.others = [...(held.others ?? []), other];
      }
      other.messages.push(message);
      emit(chatSlot(agent), "chat", conversationOf(party, other.messages, other.problem));
      emit(
        chatSlot(agent),
        "message",
        chatInterface.events.message.payload.parse({ ...message, with: party }),
      );
    },
    addMessage(agent: string, message: Message) {
      const { messages } = agentOf(agent).chat;
      const known = messages.findIndex((m) => m.id === message.id);
      if (known === -1) messages.push(message);
      else messages[known] = message;
      if (message.role === "assistant") delete agentOf(agent).chat.problem;
      // What a person or the agent said tells the chat's entry too, as the service does.
      say(agentOf(agent), "chat");
      say(agentOf(agent), "message", message);
    },
    /**
     * The person's conversation with the agent as it now is: what was said in it, and why its last
     * message got no answer if it didn't; told to whoever is listening.
     */
    converse(agent: string, said: Message[], problem?: Problem) {
      const held = agentOf(agent);
      held.chat.messages = [...said];
      if (problem) held.chat.problem = problem;
      else delete held.chat.problem;
      say(held, "chat");
    },
    /** What was said in the person's conversation with the agent, as the stand-in has it. */
    chatOf: (agent: string) => ({
      messages: agentOf(agent).chat.messages.map((m) => m.text),
    }),
    changed,
    notes,
    close: async () => {
      for (const ws of lives.clients) ws.terminate();
      for (const socket of sockets.clients) socket.terminate();
      // A page left open can hold a connection that has asked nothing yet: one it opened and never
      // used, or one about to become a socket. Closing would wait for it, so those are ended too.
      server.closeAllConnections();
      await new Promise((done) => server.close(done));
    },
  };
}
