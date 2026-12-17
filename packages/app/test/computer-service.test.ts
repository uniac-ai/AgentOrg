import assert from "node:assert/strict";
import { chmodSync, linkSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { packRevision, readyPort, verifyRecord } from "../src/computer-service.ts";

const revision = "0.0.42-desktop.1";

test("the signed marker selects one private revision independently of OpenAPI", () => {
  const pack = { revision, openapi: "0.0.42" };
  const parse = (input: object) => packRevision(`${JSON.stringify(input)}\n`);
  assert.equal(parse(pack), revision);
  assert.throws(() => parse({ ...pack, openapi: revision }));
  assert.throws(() => parse({ ...pack, revision: pack.openapi }));
  assert.throws(() => parse({ ...pack, other: true }));
  assert.throws(() => packRevision(JSON.stringify(pack)));
});

test("the sole ready frame must match the selected service, port and revision", () => {
  const frame = { type: "ready", port: 41234, revision };
  assert.equal(readyPort(frame, revision), 41234);
  for (const message of [
    null,
    "ready",
    [],
    { ...frame, type: "grant" },
    { ...frame, revision: "0.0.42" },
    { ...frame, revision: "0.0.42-desktop.2" },
    { ...frame, extra: true },
    ...[0, 443, 7731, 65536, 1234.5, "41234"].map((port) => ({ ...frame, port })),
  ])
    assert.throws(() => readyPort(message, revision));
});

test("only the owned child's exact private physical endpoint record is accepted", (t) => {
  const data = mkdtempSync(join(tmpdir(), "computer-record-"));
  t.after(() => rmSync(data, { recursive: true, force: true }));
  const file = join(data, "server.json");
  const pid = 1234;
  const port = 41234;
  const url = `http://127.0.0.1:${port}`;
  const record = JSON.stringify({ url, pid });
  const read = () => verifyRecord(data, pid, port);
  assert.throws(read);
  writeFileSync(file, record, { mode: 0o600 });
  read();
  assert.throws(() => verifyRecord(data, pid + 1, port));
  assert.throws(() => verifyRecord(data, pid, port + 1));
  for (const other of ["http://localhost:41234", "http://127.1:41234", `${url}/path`]) {
    writeFileSync(file, JSON.stringify({ url: other, pid }));
    assert.throws(read);
  }
  writeFileSync(file, record);
  chmodSync(file, 0o644);
  assert.throws(read);
  chmodSync(file, 0o600);
  const alias = join(data, "alias");
  linkSync(file, alias);
  assert.throws(read);
  rmSync(file);
  symlinkSync(alias, file);
  assert.throws(read);
});
