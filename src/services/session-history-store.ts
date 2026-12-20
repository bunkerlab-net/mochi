import { and, eq, inArray, isNull } from "drizzle-orm";
import { db } from "../db/index.js";
import {
  listeningSession as session,
  listeningSessionEntry as entry,
  listeningSessionMessage as message,
} from "../db/schema.js";
import type {
  ListeningSessionEntryStatus,
  ListeningSessionRecord,
} from "./listening-session.js";

type Database = typeof db;
type SavedState = { header: string; entries: Map<string, string> };
const validatePosition = (position: number) => {
  if (!Number.isInteger(position) || position < 1 || position > 2_147_483_647) {
    throw new RangeError(
      "History message positions must be positive 32-bit integers.",
    );
  }
};

export default class SessionHistoryStore {
  private readonly saved = new Map<string, SavedState>();
  constructor(private readonly database: Database = db) {}

  async save(record: ListeningSessionRecord): Promise<void> {
    const { entries, ...fields } = record;
    const before = this.saved.get(fields.id);
    const state: SavedState = {
      header: JSON.stringify(fields),
      entries: new Map(),
    };
    const changed = entries.flatMap((item, position) => {
      const row = { ...item, position, sessionId: fields.id };
      const serialized = JSON.stringify(row);
      state.entries.set(item.id, serialized);
      return before?.entries.get(item.id) === serialized ? [] : [row];
    });
    if (state.header === before?.header && changed.length === 0) return;
    this.database.transaction((tx) => {
      if (state.header !== before?.header) {
        const durable = {
          ...fields,
          ...(fields.endedAt ? { recoveryPending: true } : {}),
        };
        tx.insert(session)
          .values(durable)
          .onConflictDoUpdate({ target: session.id, set: durable })
          .run();
      }
      for (const row of changed) {
        tx.insert(entry)
          .values(row)
          .onConflictDoUpdate({ target: entry.id, set: row })
          .run();
      }
    });
    if (fields.endedAt) this.saved.delete(fields.id);
    else this.saved.set(fields.id, state);
  }

  private record(
    database: Pick<Database, "select">,
    row: typeof session.$inferSelect,
  ): ListeningSessionRecord {
    const { recoveryPending: _, ...fields } = row;
    const entries = database
      .select()
      .from(entry)
      .where(eq(entry.sessionId, row.id))
      .orderBy(entry.position)
      .all();
    return {
      ...fields,
      entries: entries.map(
        ({ sessionId: _id, position: _position, status, ...item }) => ({
          ...item,
          status: status as ListeningSessionEntryStatus,
        }),
      ),
    };
  }

  async load(
    sessionId: string,
    guildId: string,
  ): Promise<ListeningSessionRecord | null> {
    const row = this.database
      .select()
      .from(session)
      .where(and(eq(session.id, sessionId), eq(session.guildId, guildId)))
      .get();
    return row ? this.record(this.database, row) : null;
  }

  async loadHistoryMessages(sessionId: string): Promise<
    Array<{
      position: number;
      messageId: string | null;
      afterMessageId: string | null;
      nonce: string | null;
    }>
  > {
    const { position, messageId, afterMessageId, nonce } = message;
    return this.database
      .select({ position, messageId, afterMessageId, nonce })
      .from(message)
      .where(eq(message.sessionId, sessionId))
      .orderBy(position)
      .all();
  }

  async beginHistoryMessage(
    sessionId: string,
    position: number,
    afterMessageId: string,
    nonce: string,
  ): Promise<void> {
    validatePosition(position);
    const fields = { messageId: null, afterMessageId, nonce };
    this.database
      .insert(message)
      .values({ sessionId, position, ...fields })
      .onConflictDoUpdate({
        target: [message.sessionId, message.position],
        set: fields,
      })
      .run();
  }

  async saveHistoryMessage(
    sessionId: string,
    position: number,
    messageId: string,
  ): Promise<void> {
    validatePosition(position);
    const fields = { messageId, afterMessageId: null, nonce: null };
    this.database
      .insert(message)
      .values({ sessionId, position, ...fields })
      .onConflictDoUpdate({
        target: [message.sessionId, message.position],
        set: fields,
      })
      .run();
  }

  async deleteHistoryMessage(
    sessionId: string,
    position: number,
  ): Promise<void> {
    validatePosition(position);
    this.database
      .delete(message)
      .where(
        and(eq(message.sessionId, sessionId), eq(message.position, position)),
      )
      .run();
  }

  async interruptOpenSessions(): Promise<ListeningSessionRecord[]> {
    const interrupted = this.database.transaction((tx) => {
      const open = tx
        .select({ id: session.id })
        .from(session)
        .where(isNull(session.endedAt))
        .all()
        .map(({ id }) => id);
      if (open.length > 0) {
        const endedAt = new Date();
        tx.update(entry)
          .set({ status: "interrupted", endedAt })
          .where(
            and(inArray(entry.sessionId, open), eq(entry.status, "playing")),
          )
          .run();
        tx.update(session)
          .set({ endReason: "interrupted", endedAt, recoveryPending: true })
          .where(inArray(session.id, open))
          .run();
      }
      return tx
        .select()
        .from(session)
        .where(eq(session.recoveryPending, true))
        .orderBy(session.startedAt)
        .all()
        .map((row) => this.record(tx, row));
    });
    for (const row of interrupted) this.saved.delete(row.id);
    return interrupted;
  }

  async markRecovered(sessionId: string): Promise<void> {
    this.database
      .update(session)
      .set({ recoveryPending: false })
      .where(and(eq(session.id, sessionId), eq(session.recoveryPending, true)))
      .run();
  }
}
