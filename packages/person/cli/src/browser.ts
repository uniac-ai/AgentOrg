import childProcess from "node:child_process";

// Never put a private handoff in the macOS process list. Use a fixed script and the
// platform's default browser. NSWorkspace returns whether the system accepted the URL.
const open = `ObjC.import("AppKit");
const data = $.NSFileHandle.fileHandleWithStandardInput.readDataToEndOfFile;
const address = $.NSString.alloc.initWithDataEncoding(data, $.NSUTF8StringEncoding);
if (!$.NSWorkspace.sharedWorkspace.openURL($.NSURL.URLWithString(address))) throw Error("open");`;

export function openBrowser(url: string, signal?: AbortSignal): Promise<boolean> {
  if (signal?.aborted) return Promise.resolve(false);
  return new Promise((done) => {
    if (process.platform === "darwin") {
      const child = childProcess.spawn("/usr/bin/osascript", ["-l", "JavaScript", "-e", open], {
        stdio: ["pipe", "ignore", "ignore"],
        env: {},
        timeout: 10_000,
        signal,
      });
      child.once("error", () => done(false));
      child.once("close", (code) => done(code === 0 && !signal?.aborted));
      child.stdin.once("error", () => done(false));
      child.stdin.end(url);
      return;
    }
    const windows = process.platform === "win32";
    const child = childProcess.spawn(
      windows ? "cmd" : "xdg-open",
      windows ? ["/c", "start", '""', url] : [url],
      { stdio: "ignore", detached: true },
    );
    child.once("error", () => done(false));
    child.once("spawn", () => {
      child.unref();
      done(true);
    });
  });
}
