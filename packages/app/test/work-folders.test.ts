import assert from "node:assert/strict";
import test from "node:test";
import { type ComputerActor, type StartConnector, workFolders } from "../src/work-folders.ts";

function waiting<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function fixture(hold?: Promise<void>) {
  const host = new AbortController();
  const approval = waiting<boolean>();
  const retirement = waiting<boolean>();
  const retiring = waiting<void>();
  const joined = waiting<void>();
  const requests: string[] = [];
  const starts: Parameters<StartConnector>[0][] = [];
  const folder = workFolders(
    {
      signal: host.signal,
      stop: () => host.abort(),
      port: 41234,
      key: () => "unused",
      async connector() {
        return async (input) => {
          const left = waiting<void>();
          starts.push(input);
          joined.resolve();
          await hold;
          return {
            closed: left.promise,
            async close() {
              left.resolve();
            },
          };
        };
      },
      request(message) {
        requests.push(message.type);
        if (host.signal.aborted) return Promise.resolve(false);
        if (message.type === "grant") return approval.promise;
        retiring.resolve();
        return retirement.promise;
      },
    },
    "/workspaces",
  );
  const actor: ComputerActor = {
    hubUrl: "unused",
    actorId: "root",
    credential: "unused",
    signal: new AbortController().signal,
    ready: () => true,
  };
  const attach = () => folder.attach(actor);
  const grant = async (index = 0) => {
    const start = starts[index];
    assert.ok(start);
    return start.service.grant("a".repeat(64), "act_0123456789abcdef", new AbortController().signal)
      .folder;
  };
  return {
    host,
    folder,
    actor,
    starts,
    joined,
    approval,
    retirement,
    retiring,
    attach,
    grant,
    requests,
  };
}

test("activation is explicit, single and reversible without restoring a grant", async () => {
  const { folder, starts, requests, attach, grant } = fixture();
  assert.equal(starts.length, 0);
  const first = await attach();
  await assert.rejects(attach());
  await first.close();
  assert.equal(starts[0]?.signal.aborted, true);
  const second = await attach();
  await assert.rejects(grant());
  assert.deepEqual(requests, []);
  await folder.close();
  await second.closed;
  await assert.rejects(attach());
});

test("Off before grant acknowledgement consumes the late reply and waits for retirement", async () => {
  const { attach, grant, requests, approval, retiring, retirement } = fixture();
  const session = await attach();
  const refused = assert.rejects(grant());
  let finished = false;
  const closing = session.close().then(() => {
    finished = true;
  });
  approval.resolve(true);
  await retiring.promise;
  await assert.rejects(attach());
  assert.equal(finished, false);
  assert.deepEqual(requests, ["grant", "retire"]);
  retirement.resolve(true);
  await Promise.all([refused, closing]);
  assert.equal(finished, true);
});

test("an unconfirmed retirement fences the service and prevents reactivation", async () => {
  const { attach, grant, approval, retirement, host, folder } = fixture();
  const session = await attach();
  approval.resolve(true);
  await grant();
  retirement.resolve(false);
  await assert.rejects(session.close());
  assert.equal(host.signal.aborted, true);
  await assert.rejects(attach());
  await assert.rejects(folder.close());
});

test("document loss supersedes pending On, waits for the late join and never restarts it", async () => {
  const pending = waiting<void>();
  const { actor, attach, starts, joined, requests } = fixture(pending.promise);
  const view = new AbortController();
  actor.signal = view.signal;
  const cancelled = assert.rejects(attach());
  await joined.promise;
  view.abort();
  assert.equal(starts[0]?.signal.aborted, true);
  actor.signal = new AbortController().signal;
  await assert.rejects(attach());
  pending.resolve();
  await cancelled;
  assert.equal(starts.length, 1);
  assert.deepEqual(requests, []);
  const next = await attach();
  assert.equal(starts.length, 2);
  await next.close();
});

test("a single child has its own awaited retirement before closing the connector", async () => {
  const { attach, starts, approval, retiring, retirement, requests } = fixture();
  const session = await attach();
  const first = starts[0];
  assert.ok(first);
  const grant = new AbortController();
  const handle = first.service.grant("b".repeat(64), "act_0123456789abcdef", grant.signal);
  approval.resolve(true);
  await handle.folder;
  grant.abort();
  let done = false;
  const closed = handle.retired.then(() => {
    done = true;
  });
  await retiring.promise;
  assert.equal(done, false);
  retirement.resolve(true);
  await closed;
  assert.equal(first.signal.aborted, false);
  await session.close();
  assert.deepEqual(requests, ["grant", "retire"]);
});

test("a lost authorization during issuance consumes and retires only the late approval", async () => {
  const { actor, attach, grant, requests, retiring, retirement, approval } = fixture();
  let authorized = true;
  actor.ready = () => authorized;
  const session = await attach();
  const refused = assert.rejects(grant());
  authorized = false;
  approval.resolve(true);
  await Promise.all([refused, retiring.promise]);
  await assert.rejects(grant());
  assert.deepEqual(requests, ["grant", "retire"]);
  retirement.resolve(true);
  await session.close();
});

test("unexpected service loss closes a dormant activation without restarting it", async () => {
  const { attach, host, folder, starts, requests } = fixture();
  const session = await attach();
  host.abort();
  await session.closed;
  assert.equal(starts[0]?.signal.aborted, true);
  assert.deepEqual(requests, []);
  await assert.rejects(attach());
  assert.equal(starts.length, 1);
  await folder.close();
});

test("unexpected exit with a live grant cannot acknowledge Off or permit a replacement", async () => {
  const { attach, host, folder, starts, approval, requests } = fixture();
  const session = await attach();
  const first = starts[0];
  assert.ok(first);
  const lease = first.service.grant(
    "c".repeat(64),
    "act_0000000000000001",
    new AbortController().signal,
  );
  approval.resolve(true);
  await lease.folder;
  const closed = assert.rejects(session.closed);
  const retired = assert.rejects(lease.retired);
  host.abort();
  await Promise.all([closed, retired]);
  await assert.rejects(folder.close());
  await assert.rejects(attach());
  assert.deepEqual(requests, ["grant"]);
});
