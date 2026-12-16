import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, join, resolve, sep } from "node:path";
import { z } from "zod";

// Require the exact origin. Parsing alone normalizes shorthand addresses, credentials and paths.
const origin = z.string().refine((value) => {
  const url = URL.parse(value);
  return (
    url?.origin === value &&
    url.port !== "0" &&
    (url.protocol === "https:" ||
      (url.protocol === "http:" && url.hostname === "127.0.0.1" && Number(url.port) > 0))
  );
});
const home = z
  .string()
  .refine((path) => isAbsolute(path) && !path.includes("\0"))
  .transform((path) => resolve(path));
const frontend = home.optional();
const port = z.int().min(0).max(65535);
const name = z
  .string()
  .trim()
  .min(1)
  .max(64)
  .regex(/^[^\p{Cc}\p{Cf}]+$/u)
  .optional();

/** Static options only. A pairing code belongs to one invocation and is never configuration. */
const config = z.discriminatedUnion("mode", [
  z.strictObject({ mode: z.literal("local"), home, frontend, port: port.optional(), name }),
  z.strictObject({
    mode: z.literal("connect"),
    home,
    frontend,
    port: port.default(0),
    coordinator: origin,
    name,
  }),
  z.strictObject({
    mode: z.literal("coordinator"),
    home,
    frontend,
    noFrontend: z.boolean().optional(),
    port: port.optional(),
    publicOrigin: origin.refine((value) => value.startsWith("https:")).optional(),
  }),
  z.strictObject({ mode: z.literal("provider"), home, coordinator: origin, name }),
  z.strictObject({
    mode: z.literal("frontend"),
    home,
    frontend,
    port: port.default(0),
    coordinator: origin,
  }),
]);

export type DistributionConfig = z.input<typeof config>;

export function configOf(input: unknown) {
  const parsed = config.safeParse(input);
  if (
    !parsed.success ||
    (parsed.data.mode === "coordinator" && parsed.data.noFrontend && parsed.data.frontend)
  )
    throw new Error("Invalid AgentOrg configuration.");
  return parsed.data;
}

/** A missing child of an alias can still be inside the program or its public assets. */
export function outside(home: string, folder: string) {
  if (home === resolve(folder) || home.startsWith(resolve(folder) + sep))
    throw new Error("Choose a home outside the program.");
  let parent = home;
  while (parent !== dirname(parent) && !lstatSync(parent, { throwIfNoEntry: false }))
    parent = dirname(parent);
  const location = realpathSync.native(parent);
  const base = realpathSync.native(folder);
  if (location === base || location.startsWith(base + sep))
    throw new Error("Choose a home outside the program.");
}

export function matchedFrontend(folder: string, version: string, home: string) {
  outside(home, folder);
  for (const file of [
    "frontend.json",
    "index.html",
    "app.js",
    "app.css",
    "icon-16.png",
    "icon-32.png",
  ])
    if (!lstatSync(join(folder, file)).isFile()) throw new Error("Incomplete frontend.");
  const page = JSON.parse(readFileSync(join(folder, "frontend.json"), "utf8"));
  if (page.version !== version || page.contract !== 1)
    throw new Error("The frontend and coordinator versions differ.");
  return realpathSync.native(folder);
}

/** Check native host paths before opening a coordinator or making any pairing request. */
export function checkDesktopHome(home: string, local: boolean) {
  let parent = home;
  while (parent !== dirname(parent) && !lstatSync(parent, { throwIfNoEntry: false }))
    parent = dirname(parent);
  if (realpathSync.native(parent) !== parent) throw new Error("Use a private desktop directory.");
  for (const path of local ? [home, join(home, "coordinator")] : [home]) {
    const info = lstatSync(path, { throwIfNoEntry: false });
    if (info && (!info.isDirectory() || info.uid !== process.getuid?.() || info.mode & 0o077))
      throw new Error("Use a private desktop directory.");
  }
  if (local) {
    const file = lstatSync(join(home, "coordinator", ".agentorg-coordinator"), {
      throwIfNoEntry: false,
    });
    if (file && (!file.isFile() || file.nlink !== 1 || file.uid !== process.getuid?.()))
      throw new Error("Invalid desktop coordinator marker.");
  }
}

/** Only after checking the program and public assets may startup mark its private directory. */
export function coordinatorHome(folder: string, requireExisting = false) {
  const marker = join(folder, ".agentorg-coordinator");
  if (!existsSync(marker)) {
    if (requireExisting) throw new Error("Local programs require their existing coordinator home.");
    if (existsSync(folder) && readdirSync(folder).length)
      throw new Error("Use a new directory or an existing coordinator home.");
    mkdirSync(folder, { recursive: true, mode: 0o700 });
    writeFileSync(marker, "1\n", { flag: "wx", mode: 0o600 });
  }
  if (readFileSync(marker, "utf8") !== "1\n")
    throw new Error("The coordinator home version is unsupported.");
  return folder;
}

/** Both coordinator entry points validate every path before writing the home marker. */
export function coordinatorOptions(
  options: ReturnType<typeof configOf>,
  root: string,
  version: string,
) {
  if (options.mode !== "local" && options.mode !== "coordinator")
    throw new Error("Use coordinator configuration.");
  outside(options.home, root);
  const frontend =
    options.mode === "coordinator" && options.noFrontend
      ? undefined
      : matchedFrontend(options.frontend ?? join(root, "frontend"), version, options.home);
  const local = options.mode === "local";
  const home = local ? join(options.home, "coordinator") : options.home;
  let requireExisting = false;
  if (local) {
    for (const name of ["coordinator", "provider", "computer"]) {
      const child = join(options.home, name);
      outside(child, root);
      if (frontend) outside(child, frontend);
      const info = lstatSync(child, { throwIfNoEntry: false });
      if (info && (!info.isDirectory() || (name !== "coordinator" && info.mode & 0o077)))
        throw new Error("Use separate private local directories.");
      // Local starts these programs only after marking its coordinator. Connect keeps its
      // independent devices under desktop/<origin>/<device> and can precede the first Local run.
      if (info && name !== "coordinator") requireExisting = true;
    }
  }
  return {
    home: coordinatorHome(home, requireExisting),
    frontend,
    version,
    port: options.port,
    enrollment: true,
    publicOrigin: local ? undefined : options.publicOrigin,
  };
}
