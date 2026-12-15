import { Database } from "bun:sqlite";
import crypto from "node:crypto";
import { mkdirSync } from "node:fs";
import path from "node:path";

export interface TopicRecord {
  readonly threadId: number;
  readonly sessionId: string;
  readonly projectId: string;
  readonly repo: string;
  readonly taskSlug: string;
  readonly worktreeDir: string;
  readonly status: "active" | "closing" | "closed";
  readonly activeFormShortId: string | null;
  readonly createdAt: number;
}

export type InteractionKind = "permission" | "form" | "force_done";
export type InteractionStatus = "pending" | "resolving" | "resolved" | "expired";

export interface PendingInteraction {
  readonly shortId: string;
  readonly kind: InteractionKind;
  readonly opencodeId: string;
  readonly sessionId: string;
  readonly threadId: number;
  readonly chatId: number;
  readonly messageId: number | null;
  readonly payloadJson: string;
  readonly status: InteractionStatus;
  readonly action: string | null;
  readonly expiresAt: number;
  readonly createdAt: number;
}

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS topics (
  thread_id INTEGER PRIMARY KEY,
  session_id TEXT UNIQUE NOT NULL,
  project_id TEXT NOT NULL,
  repo TEXT NOT NULL,
  task_slug TEXT NOT NULL,
  worktree_dir TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active',
  active_form_short_id TEXT,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS pending_interactions (
  short_id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  opencode_id TEXT UNIQUE NOT NULL,
  session_id TEXT NOT NULL,
  thread_id INTEGER NOT NULL,
  chat_id INTEGER NOT NULL,
  message_id INTEGER,
  payload_json TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  action TEXT,
  expires_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_pending_session
  ON pending_interactions(session_id, kind, status);

CREATE INDEX IF NOT EXISTS idx_pending_expires
  ON pending_interactions(status, expires_at);
`;

function mapTopicRow(row: Record<string, unknown>): TopicRecord {
  return {
    threadId: Number(row.thread_id),
    sessionId: String(row.session_id),
    projectId: String(row.project_id),
    repo: String(row.repo),
    taskSlug: String(row.task_slug),
    worktreeDir: String(row.worktree_dir),
    status: row.status as TopicRecord["status"],
    activeFormShortId:
      row.active_form_short_id === null
        ? null
        : String(row.active_form_short_id),
    createdAt: Number(row.created_at),
  };
}

function mapInteractionRow(row: Record<string, unknown>): PendingInteraction {
  return {
    shortId: String(row.short_id),
    kind: row.kind as InteractionKind,
    opencodeId: String(row.opencode_id),
    sessionId: String(row.session_id),
    threadId: Number(row.thread_id),
    chatId: Number(row.chat_id),
    messageId: row.message_id === null ? null : Number(row.message_id),
    payloadJson: String(row.payload_json),
    status: row.status as InteractionStatus,
    action: row.action === null ? null : String(row.action),
    expiresAt: Number(row.expires_at),
    createdAt: Number(row.created_at),
  };
}

export class BotStore {
  private readonly db: Database;

  constructor(dbPath: string) {
    if (dbPath !== ":memory:") {
      mkdirSync(path.dirname(dbPath), { recursive: true });
    }
    this.db = new Database(dbPath, { create: true });
    this.db.exec("PRAGMA journal_mode = WAL;");
    this.db.exec("PRAGMA synchronous = NORMAL;");
    this.db.exec("PRAGMA busy_timeout = 5000;");
    this.db.exec("PRAGMA foreign_keys = ON;");
    this.db.exec(SCHEMA_SQL);
  }

  ping(): boolean {
    const row = this.db.query("SELECT 1 AS ok").get() as { ok: number } | null;
    return row?.ok === 1;
  }

  close(): void {
    this.db.close();
  }

  upsertTopic(input: {
    threadId: number;
    sessionId: string;
    projectId: string;
    repo: string;
    taskSlug: string;
    worktreeDir: string;
    status?: TopicRecord["status"];
  }): void {
    this.db
      .query(
        `INSERT INTO topics (thread_id, session_id, project_id, repo, task_slug, worktree_dir, status, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(thread_id) DO UPDATE SET
           session_id = excluded.session_id,
           project_id = excluded.project_id,
           repo = excluded.repo,
           task_slug = excluded.task_slug,
           worktree_dir = excluded.worktree_dir,
           status = excluded.status`,
      )
      .run(
        input.threadId,
        input.sessionId,
        input.projectId,
        input.repo,
        input.taskSlug,
        input.worktreeDir,
        input.status ?? "active",
        Date.now(),
      );
  }

  getTopicByThread(threadId: number): TopicRecord | undefined {
    const row = this.db
      .query("SELECT * FROM topics WHERE thread_id = ?")
      .get(threadId) as Record<string, unknown> | null;
    return row ? mapTopicRow(row) : undefined;
  }

  getTopicBySession(sessionId: string): TopicRecord | undefined {
    const row = this.db
      .query("SELECT * FROM topics WHERE session_id = ?")
      .get(sessionId) as Record<string, unknown> | null;
    return row ? mapTopicRow(row) : undefined;
  }

  listActiveTopics(): TopicRecord[] {
    const rows = this.db
      .query("SELECT * FROM topics WHERE status = 'active' ORDER BY created_at DESC")
      .all() as Record<string, unknown>[];
    return rows.map(mapTopicRow);
  }

  setTopicStatus(threadId: number, status: TopicRecord["status"]): void {
    this.db
      .query("UPDATE topics SET status = ? WHERE thread_id = ?")
      .run(status, threadId);
  }

  setActiveForm(threadId: number, formShortId: string | null): void {
    this.db
      .query("UPDATE topics SET active_form_short_id = ? WHERE thread_id = ?")
      .run(formShortId, threadId);
  }

  deleteTopic(threadId: number): void {
    this.db.query("DELETE FROM topics WHERE thread_id = ?").run(threadId);
  }

  /**
   * Idempotently inserts a pending interaction keyed on `opencode_id`.
   * Returns the created record ONLY if newly inserted (`null` if duplicate).
   */
  insertInteractionIfNew(input: {
    kind: InteractionKind;
    opencodeId: string;
    sessionId: string;
    threadId: number;
    chatId: number;
    payload: unknown;
    expiresAt: number;
  }): PendingInteraction | null {
    const shortId = crypto.randomBytes(5).toString("hex"); // 10 chars, well under 64B callback_data
    const now = Date.now();
    const res = this.db
      .query(
        `INSERT OR IGNORE INTO pending_interactions
         (short_id, kind, opencode_id, session_id, thread_id, chat_id, payload_json, status, expires_at, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)`,
      )
      .run(
        shortId,
        input.kind,
        input.opencodeId,
        input.sessionId,
        input.threadId,
        input.chatId,
        JSON.stringify(input.payload),
        input.expiresAt,
        now,
      );
    if (res.changes !== 1) return null;
    return this.getInteractionByShortId(shortId) ?? null;
  }

  setInteractionMessageId(shortId: string, messageId: number): void {
    this.db
      .query("UPDATE pending_interactions SET message_id = ? WHERE short_id = ?")
      .run(messageId, shortId);
  }

  updateInteractionPayload(shortId: string, payload: unknown): void {
    this.db
      .query("UPDATE pending_interactions SET payload_json = ? WHERE short_id = ?")
      .run(JSON.stringify(payload), shortId);
  }

  getInteractionByShortId(shortId: string): PendingInteraction | undefined {
    const row = this.db
      .query("SELECT * FROM pending_interactions WHERE short_id = ?")
      .get(shortId) as Record<string, unknown> | null;
    return row ? mapInteractionRow(row) : undefined;
  }

  getInteractionByOpencodeId(opencodeId: string): PendingInteraction | undefined {
    const row = this.db
      .query("SELECT * FROM pending_interactions WHERE opencode_id = ?")
      .get(opencodeId) as Record<string, unknown> | null;
    return row ? mapInteractionRow(row) : undefined;
  }

  listPendingInteractions(kind?: InteractionKind): PendingInteraction[] {
    const rows = kind
      ? (this.db
          .query(
            "SELECT * FROM pending_interactions WHERE status = 'pending' AND kind = ?",
          )
          .all(kind) as Record<string, unknown>[])
      : (this.db
          .query("SELECT * FROM pending_interactions WHERE status = 'pending'")
          .all() as Record<string, unknown>[]);
    return rows.map(mapInteractionRow);
  }

  /**
   * Atomic CAS protecting against Telegram button double-taps and TTL sweeper races.
   * Returns the claimed row if this caller won, or `undefined` if already claimed/resolved.
   */
  claimInteraction(
    shortId: string,
    action: string,
  ): PendingInteraction | undefined {
    const row = this.db
      .query(
        `UPDATE pending_interactions
         SET status = 'resolving', action = ?
         WHERE short_id = ? AND status = 'pending'
         RETURNING *`,
      )
      .get(action, shortId) as Record<string, unknown> | null;
    return row ? mapInteractionRow(row) : undefined;
  }

  revertClaimToPending(shortId: string): void {
    this.db
      .query(
        `UPDATE pending_interactions
         SET status = 'pending', action = NULL
         WHERE short_id = ? AND status = 'resolving'`,
      )
      .run(shortId);
  }

  markInteractionStatus(
    shortId: string,
    status: "resolved" | "expired",
    action?: string,
  ): void {
    if (action !== undefined) {
      this.db
        .query(
          "UPDATE pending_interactions SET status = ?, action = ? WHERE short_id = ?",
        )
        .run(status, action, shortId);
    } else {
      this.db
        .query("UPDATE pending_interactions SET status = ? WHERE short_id = ?")
        .run(status, shortId);
    }
  }

  /**
   * Atomically claims expired pending interactions for TTL auto-rejection.
   */
  claimExpiredInteractions(nowMs = Date.now()): PendingInteraction[] {
    const rows = this.db
      .query(
        `UPDATE pending_interactions
         SET status = 'resolving', action = 'timeout'
         WHERE status = 'pending' AND expires_at <= ?
         RETURNING *`,
      )
      .all(nowMs) as Record<string, unknown>[];
    return rows.map(mapInteractionRow);
  }

  /**
   * OpenCode V2 rejects ALL pending permissions in a session when any one is rejected.
   * Marks sibling pending permissions as expired and returns them so the bot clears their buttons.
   */
  expireSiblingPermissions(
    sessionId: string,
    excludeShortId?: string,
  ): PendingInteraction[] {
    const rows = excludeShortId
      ? (this.db
          .query(
            `UPDATE pending_interactions
             SET status = 'expired', action = 'sibling_rejected'
             WHERE session_id = ? AND kind = 'permission' AND status = 'pending' AND short_id != ?
             RETURNING *`,
          )
          .all(sessionId, excludeShortId) as Record<string, unknown>[])
      : (this.db
          .query(
            `UPDATE pending_interactions
             SET status = 'expired', action = 'sibling_rejected'
             WHERE session_id = ? AND kind = 'permission' AND status = 'pending'
             RETURNING *`,
          )
          .all(sessionId) as Record<string, unknown>[]);
    return rows.map(mapInteractionRow);
  }
}
