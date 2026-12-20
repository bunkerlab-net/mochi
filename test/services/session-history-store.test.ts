import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { drizzle } from "drizzle-orm/bun-sqlite";
import { getTableConfig } from "drizzle-orm/sqlite-core";
import { migrate } from "drizzle-orm/bun-sqlite/migrator";
import {
  cpSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as schema from "../../src/db/schema.js";
import ListeningSession from "../../src/services/listening-session.js";
import { MediaSource } from "../../src/services/player.js";
import SessionHistoryStore from "../../src/services/session-history-store.js";

test("upgrades a populated Mochi database and recovers history across reopen", async () => {
  const dir = mkdtempSync(join(tmpdir(), "mochi-history-"));
  let sql = new Database(join(dir, "test.sqlite"));
  const connect = () => drizzle(sql, { schema });
  try {
    const original = join(dir, "original");
    cpSync("drizzle", original, { recursive: true });
    const journal = join(original, "meta/_journal.json");
    const metadata = JSON.parse(readFileSync(journal, "utf8"));
    metadata.entries = metadata.entries.filter(
      ({ idx }: { idx: number }) => idx < 3,
    );
    writeFileSync(journal, JSON.stringify(metadata));
    migrate(connect(), { migrationsFolder: original });
    connect()
      .insert(schema.setting)
      .values({ guildId: "old", playlistLimit: 4 })
      .run();
    connect()
      .insert(schema.playerState)
      .values({ guildId: "old", queue: [], status: 1 })
      .run();

    migrate(connect(), { migrationsFolder: "drizzle" });
    expect(connect().select().from(schema.setting).get()?.playlistLimit).toBe(
      4,
    );
    expect(connect().select().from(schema.playerState).get()?.guildId).toBe(
      "old",
    );
    let store = new SessionHistoryStore(connect());
    const listening = new ListeningSession("guild", store);
    listening.prepare("voice", "private");
    listening.startTrack(
      {
        title: "track",
        artist: "artist",
        url: "track",
        source: MediaSource.Youtube,
        requestedBy: "listener",
        length: 23.5,
        offset: 2.5,
      },
      "voice",
      1,
    );
    await listening.setMessage("private", "main");
    await listening.flush();
    const id = listening.snapshot()!.id;
    await expect(store.load(id, "other-guild")).resolves.toBeNull();
    await expect(store.load(id, "guild")).resolves.toMatchObject({
      messageId: "main",
    });
    await expect(
      store.beginHistoryMessage(id, 0, "main", "invalid"),
    ).rejects.toThrow("positive 32-bit");
    await store.saveHistoryMessage(id, 2, "second");
    await store.beginHistoryMessage(id, 1, "main", "nonce");
    sql.close();
    sql = new Database(join(dir, "test.sqlite"));
    store = new SessionHistoryStore(connect());
    await expect(store.loadHistoryMessages(id)).resolves.toEqual([
      { position: 1, messageId: null, afterMessageId: "main", nonce: "nonce" },
      { position: 2, messageId: "second", afterMessageId: null, nonce: null },
    ]);
    const [interrupted] = await store.interruptOpenSessions();
    expect(interrupted).toMatchObject({
      id,
      channelId: "private",
      endReason: "interrupted",
      entries: [{ status: "interrupted", length: 23.5, offset: 2.5 }],
    });
    expect(interrupted?.endedAt).toBeInstanceOf(Date);
    await expect(store.interruptOpenSessions()).resolves.toHaveLength(1);
    await store.saveHistoryMessage(id, 1, "first");
    await store.deleteHistoryMessage(id, 2);
    await expect(store.loadHistoryMessages(id)).resolves.toEqual([
      { position: 1, messageId: "first", afterMessageId: null, nonce: null },
    ]);
    await store.markRecovered(id);
    await expect(store.interruptOpenSessions()).resolves.toEqual([]);
  } finally {
    sql.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("history schema declares stable indexing and unique message positions", () => {
  expect(getTableConfig(schema.listeningSession).indexes).toHaveLength(3);
  expect(schema.listeningSession.startedAt.getSQLType()).toBe("DATETIME");
  expect(getTableConfig(schema.listeningSessionEntry).indexes).toHaveLength(1);
  for (const table of [
    schema.listeningSessionEntry,
    schema.listeningSessionMessage,
  ]) {
    expect(getTableConfig(table).foreignKeys[0]?.reference().foreignTable).toBe(
      schema.listeningSession,
    );
  }
  expect(
    getTableConfig(schema.listeningSessionMessage).primaryKeys,
  ).toHaveLength(1);
});
