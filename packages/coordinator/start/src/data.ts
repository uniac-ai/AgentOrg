// The single coordinator holding the home lock owns both the placement and the data.
// Each handle is scoped to one agent. Assigning a new handle revokes the previous one.
import { chmodSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import type { agentExecution } from "@agentorg/interfaces";
import type { Slot } from "@agentorg/sdk";

type Assignment = Parameters<Slot<typeof agentExecution>["call"]["assign"]>[0];
export type RecordOfAgent = {
  agent: string;
  executor: string;
  creatable: string;
  instructions: string;
  answers: Assignment["answers"];
  stopped: boolean;
  mounted?: Assignment["mounted"];
  scope?: string | undefined;
};

type Json = null | string | number | boolean | Json[] | { [key: string]: Json };
type Page = { prefix?: string | undefined; after?: string | undefined; limit?: number | undefined };

// A one-time local installation receipt. Neither this row nor its IDs are grants.
export type LocalSetup = {
  chatgpt: string | null;
  executor: string | null;
  pending: string | null;
  phase: "preparing" | "complete";
};

export class AgentData {
  readonly #db: DatabaseSync;
  readonly #current = new Map<string, symbol>();

  constructor(file: string) {
    this.#db = new DatabaseSync(file);
    try {
      chmodSync(file, 0o600);
      this.#db.exec(`
        CREATE TABLE IF NOT EXISTS placements (
          agent TEXT PRIMARY KEY, record TEXT NOT NULL
        ) WITHOUT ROWID;
        CREATE TABLE IF NOT EXISTS executors (
          id TEXT PRIMARY KEY
        ) WITHOUT ROWID;
        CREATE TABLE IF NOT EXISTS agent_data (
          agent TEXT NOT NULL, key TEXT NOT NULL, value TEXT NOT NULL,
          PRIMARY KEY(agent,key)
        ) WITHOUT ROWID;
      `);
    } catch (error) {
      this.#db.close();
      throw error;
    }
  }

  agents(): RecordOfAgent[] {
    return this.#db
      .prepare("SELECT record FROM placements")
      .all()
      .map((row) => JSON.parse(row.record as string));
  }

  save(record: RecordOfAgent) {
    this.#db
      .prepare(
        "INSERT INTO placements VALUES (?,?) ON CONFLICT(agent) DO UPDATE SET record=excluded.record",
      )
      .run(record.agent, JSON.stringify(record));
  }

  executors() {
    return this.#db
      .prepare("SELECT id FROM executors ORDER BY id")
      .all()
      .map((row) => row.id as string);
  }

  // Only the all-in-one composition opens the setup journal.
  localSetup(): LocalSetup | undefined {
    this.#db.exec(`CREATE TABLE IF NOT EXISTS local_setup (
      id INTEGER PRIMARY KEY CHECK(id = 1), chatgpt TEXT, executor TEXT, pending TEXT, phase TEXT NOT NULL
    )`);
    return this.#db
      .prepare("SELECT chatgpt, executor, pending, phase FROM local_setup WHERE id=1")
      .get() as LocalSetup | undefined;
  }

  stageLocal({ chatgpt, executor, pending, phase }: LocalSetup, before?: LocalSetup) {
    if (!before) {
      this.#db
        .prepare("INSERT INTO local_setup VALUES (1, ?, ?, ?, ?)")
        .run(chatgpt, executor, pending, phase);
      return;
    }
    const change = this.#db
      .prepare(`UPDATE local_setup SET chatgpt=?, executor=?, pending=?
      WHERE id=1 AND phase='preparing' AND chatgpt IS ? AND executor IS ? AND pending IS ?`)
      .run(chatgpt, executor, pending, before.chatgpt, before.executor, before.pending);
    if (change.changes !== 1) throw new Error("The local setup changed.");
  }

  register(id: string, add: boolean, localAccount?: string) {
    const change = this.#db.prepare(
      add ? "INSERT OR IGNORE INTO executors VALUES (?)" : "DELETE FROM executors WHERE id=?",
    );
    if (localAccount === undefined) {
      change.run(id);
      return;
    }
    // An interruption cannot leave a registered executor with a reusable setup.
    // Detach removes only the registration, never this terminal receipt.
    this.#db.exec("BEGIN IMMEDIATE");
    try {
      const done = this.#db
        .prepare(`UPDATE local_setup SET phase='complete'
        WHERE id=1 AND chatgpt=? AND executor=? AND pending IS NULL AND phase='preparing'`)
        .run(localAccount, id);
      if (!add || done.changes !== 1) throw new Error("The local setup changed.");
      change.run(id);
      this.#db.exec("COMMIT");
    } catch (error) {
      this.#db.exec("ROLLBACK");
      throw error;
    }
  }

  close() {
    this.#current.clear();
    this.#db.close();
  }

  revoke(agent: string) {
    this.#current.delete(agent);
  }

  remove(agent: string) {
    this.revoke(agent);
    this.#db.exec("BEGIN IMMEDIATE");
    try {
      this.#db.prepare("DELETE FROM agent_data WHERE agent = ?").run(agent);
      this.#db.prepare("DELETE FROM placements WHERE agent = ?").run(agent);
      this.#db.exec("COMMIT");
    } catch (error) {
      this.#db.exec("ROLLBACK");
      throw error;
    }
  }

  /** Read without granting access to an executor. */
  read(agent: string, key: string): { value?: Json } {
    const row = this.#db
      .prepare("SELECT value FROM agent_data WHERE agent = ? AND key = ?")
      .get(agent, key);
    return row ? { value: JSON.parse(row.value as string) as Json } : {};
  }

  assign(agent: string) {
    const db = this.#db;
    const generation = Symbol();
    this.#current.set(agent, generation);
    // No yield between checking the handle and the statement. This applies to one process only.
    const check = () => {
      if (this.#current.get(agent) !== generation) throw new Error("The assignment expired.");
    };
    return {
      get: async ({ key }: { key: string }) => {
        check();
        return this.read(agent, key);
      },
      set: async ({ key, value }: { key: string; value: Json }): Promise<Record<string, never>> => {
        check();
        db.prepare(
          "INSERT INTO agent_data(agent,key,value) VALUES(?,?,?) ON CONFLICT(agent,key) DO UPDATE SET value = excluded.value",
        ).run(agent, key, JSON.stringify(value));
        return {};
      },
      delete: async ({ key }: { key: string }) => {
        check();
        const result = db
          .prepare("DELETE FROM agent_data WHERE agent = ? AND key = ?")
          .run(agent, key);
        return { deleted: result.changes === 1 };
      },
      list: async ({ prefix = "", after, limit = 1000 }: Page) => {
        check();
        if (!Number.isInteger(limit) || limit < 1 || limit > 1000)
          throw new RangeError("Invalid page size.");
        const rows = db
          .prepare(`
          SELECT key FROM agent_data WHERE agent = ? AND key >= ? AND (? IS NULL OR key > ?)
          AND substr(key,1,length(?)) = ? ORDER BY key LIMIT ?
        `)
          .all(agent, prefix, after ?? null, after ?? null, prefix, prefix, limit + 1);
        const keys = rows.slice(0, limit).map((row) => row.key as string);
        return { keys, next: rows.length > limit ? (keys.at(-1) ?? null) : null };
      },
    };
  }
}
