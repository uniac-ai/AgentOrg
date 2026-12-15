// Loaded only by the installed `agentorg open` in page-packed. Match the real dispatch
// and hand its one address back to the test on fd 3 without starting a host process.
import childProcess from "node:child_process";
import { EventEmitter } from "node:events";
import { writeSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { Writable } from "node:stream";
import { isDeepStrictEqual } from "node:util";

const open = `ObjC.import("AppKit");
const data = $.NSFileHandle.fileHandleWithStandardInput.readDataToEndOfFile;
const address = $.NSString.alloc.initWithDataEncoding(data, $.NSUTF8StringEncoding);
if (!$.NSWorkspace.sharedWorkspace.openURL($.NSURL.URLWithString(address))) throw Error("open");`;

function reject() {
  throw new Error("Unexpected browser handoff");
}
function requireMatch(ok) {
  if (!ok) reject();
}

const [command, flag, home, ...rest] = process.argv.slice(2);
requireMatch(command === "open" && flag === "--home" && home && !rest.length);
// Only this command gets the stand-in. Reject other ways to launch an opener, too.
for (const name of ["exec", "execFile", "execSync", "execFileSync", "spawnSync", "fork"])
  childProcess[name] = reject;
let called = false;
childProcess.spawn = (program, args, options) => {
  requireMatch(!called);
  called = true;
  const child = new EventEmitter();
  let sent = false;
  function send(data) {
    const bytes = Buffer.from(data);
    requireMatch(!sent && bytes.length > 0 && bytes.length <= 1024);
    sent = true;
    requireMatch(writeSync(3, bytes) === bytes.length);
  }

  if (process.platform === "darwin") {
    requireMatch(program === "/usr/bin/osascript");
    requireMatch(isDeepStrictEqual(args, ["-l", "JavaScript", "-e", open]));
    requireMatch(
      isDeepStrictEqual(options, {
        stdio: ["pipe", "ignore", "ignore"],
        env: {},
        timeout: 10_000,
        signal: undefined,
      }),
    );
    child.stdin = new Writable({
      write(chunk, _encoding, done) {
        send(chunk);
        done();
      },
    });
    child.stdin.once("finish", () => child.emit("close", 0));
  } else {
    requireMatch(program === "xdg-open" && args?.length === 1 && typeof args[0] === "string");
    requireMatch(isDeepStrictEqual(options, { stdio: "ignore", detached: true }));
    queueMicrotask(() => {
      child.unref = () => send(args[0]);
      child.emit("spawn");
    });
  }
  return child;
};
syncBuiltinESMExports();
