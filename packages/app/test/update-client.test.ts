import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingHttpHeaders } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

// dist/test/update-client.test.js → the app's built command, and what sends its requests to npm's
// registry to a stand-in.
const here = dirname(fileURLToPath(import.meta.url));
const cli = join(here, "..", "src", "cli.js");
const standIn = pathToFileURL(join(here, "registry-stand-in.js")).href;

test("the cli hands in its own version: status's update check says agentorg/<its version>, and its line names it", async (t) => {
  const { version } = JSON.parse(readFileSync(join(here, "..", "..", "package.json"), "utf8")) as {
    version: string;
  };
  // npm's dist-tags on 127.0.0.1, naming a release newer than any; each request kept.
  const asked: { url?: string; headers: IncomingHttpHeaders }[] = [];
  const server = createServer((request, response) => {
    asked.push({ url: request.url, headers: request.headers });
    if (request.url === "/-/package/@agentorg/cli/dist-tags") response.end('{"next":"99.0.0"}');
    else response.writeHead(404).end();
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  t.after(() => server.close());
  // An account the one line installed AgentOrg in, on next, with stand-ins first on the PATH for
  // what could change something of this machine's: each keeps a line if it is run.
  const account = mkdtempSync(join(tmpdir(), "agentorg-account-"));
  t.after(() => rmSync(account, { recursive: true, force: true }));
  mkdirSync(join(account, ".agentorg"));
  writeFileSync(join(account, ".agentorg", "channel"), "next\n");
  const bin = join(account, "bin");
  mkdirSync(bin);
  const called = join(account, "called");
  for (const name of ["launchctl", "open", "xdg-open", "curl", "bash"])
    writeFileSync(join(bin, name), `#!/bin/sh\necho "${name} $*" >>"${called}"\nexit 1\n`, {
      mode: 0o755,
    });
  const home = join(account, "home");
  const shown = await new Promise<{ code: number; stdout: string; stderr: string }>((done) =>
    execFile(
      process.execPath,
      ["--import", standIn, cli, "status", "--home", home],
      {
        env: {
          ...process.env,
          HOME: account,
          PATH: `${bin}:${process.env.PATH}`,
          AGENTORG_TEST_REGISTRY: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
        },
        timeout: 30_000,
        killSignal: "SIGKILL",
      },
      (error, stdout, stderr) =>
        done({ code: error ? Number(error.code ?? 1) : 0, stdout, stderr }),
    ),
  );
  assert.equal(shown.stderr, "");
  assert.equal(shown.code, 3);
  // The one request: npm's dist-tags, saying who asks as the cli, at the cli's own version.
  assert.deepEqual(
    asked.map(({ url }) => url),
    ["/-/package/@agentorg/cli/dist-tags"],
  );
  assert.equal(asked[0]?.headers["user-agent"], `agentorg/${version}`);
  assert.equal(
    shown.stdout,
    [
      `AgentOrg isn't running on ${home}.`,
      ...(process.platform === "darwin"
        ? ["It isn't set up as a service. agentorg start sets it up."]
        : []),
      `Update available: ${version} → 99.0.0. Run agentorg update. Release notes: https://github.com/uniac-ai/AgentOrg/releases/tag/v99.0.0`,
      "",
    ].join("\n"),
  );
  assert.equal(existsSync(called), false, existsSync(called) ? readFileSync(called, "utf8") : "");
});
