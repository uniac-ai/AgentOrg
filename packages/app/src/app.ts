// The app, put together: the coordinator's Hub and the person's gateway, with the programs as its
// first run and the shell this package carries as its frontend.
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { openHub } from "@agentorg/coordinator";
import { frontendOf, type Gateway, type GatewayOptions, startGateway } from "@agentorg/gateway";
import { type Programs, type ProgramsOptions, startPrograms } from "./programs.js";

export interface AppOptions
  extends Pick<GatewayOptions<Programs>, "home" | "port" | "defaultPort"> {
  /** The frontend's folder; the one this package carries by default, if it carries one. */
  frontend?: string;
  /**
   * How the first run, at each start, logs, reaches ChatGPT and finds a computer service: the
   * app's own by default.
   */
  firstRun?: Pick<ProgramsOptions, "fetch" | "log" | "computer" | "assistant" | "carried">;
}

export type App = Gateway<Programs>;

/** The cli's version: this core's, which its own frontend has too. */
const VERSION = (
  JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")) as {
    version: string;
  }
).version;

/** The frontend this package carries, `@agentorg/shell`'s build, when it is installed with it. */
function carriedFrontend(): string | undefined {
  try {
    return join(
      dirname(createRequire(import.meta.url).resolve("@agentorg/shell/package.json")),
      "dist",
    );
  } catch {
    return undefined;
  }
}

/**
 * The app: the Hub, opened once the Actors an earlier release left are closed, and the gateway,
 * which runs the programs beside serving, with the frontend given, else the one this package
 * carries.
 */
export async function startApp(options: AppOptions): Promise<App> {
  const { frontend = carriedFrontend(), firstRun, ...where } = options;
  // Before anything is opened: a frontend that won't do refuses the start.
  frontendOf(frontend, VERSION);
  const { hub, hubUrl, closeListener } = await openHub({ home: where.home });
  return startGateway({
    ...where,
    hub,
    hubUrl,
    closeListener,
    frontend,
    version: VERSION,
    startPrograms: (person, given) => startPrograms(person, { ...given, ...firstRun }),
  });
}
