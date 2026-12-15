import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { BotStore } from "../src/store.ts";

describe("BotStore (SQLite WAL + atomic CAS)", () => {
  test("persists topics, deduplicates interactions, and enforces atomic CAS", () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "bot-store-test-"));
    const dbPath = path.join(dir, "bot.db");
    const store = new BotStore(dbPath);

    try {
      expect(store.ping()).toBe(true);

      store.upsertTopic({
        threadId: 42,
        sessionId: "ses_abc",
        projectId: "prj_123",
        repo: "demo",
        taskSlug: "fix-bug",
        worktreeDir: "/workspaces/.worktrees/demo/fix-bug",
      });
      expect(store.getTopicByThread(42)?.sessionId).toBe("ses_abc");
      expect(store.getTopicBySession("ses_abc")?.threadId).toBe(42);

      // Idempotent insertion keyed by opencode_id
      const first = store.insertInteractionIfNew({
        kind: "permission",
        opencodeId: "per_1",
        sessionId: "ses_abc",
        threadId: 42,
        chatId: -100123,
        payload: { action: "shell" },
        expiresAt: Date.now() + 60_000,
      });
      const dup = store.insertInteractionIfNew({
        kind: "permission",
        opencodeId: "per_1",
        sessionId: "ses_abc",
        threadId: 42,
        chatId: -100123,
        payload: { action: "shell" },
        expiresAt: Date.now() + 60_000,
      });
      expect(first).not.toBeNull();
      expect(dup).toBeNull();
      expect(`p:${first!.shortId}:o`.length).toBeLessThan(64);

      // Double-tap CAS: only first claimer wins
      const win = store.claimInteraction(first!.shortId, "once");
      const lose = store.claimInteraction(first!.shortId, "reject");
      expect(win?.shortId).toBe(first!.shortId);
      expect(lose).toBeUndefined();

      // Sibling permission expiration
      const sib = store.insertInteractionIfNew({
        kind: "permission",
        opencodeId: "per_2",
        sessionId: "ses_abc",
        threadId: 42,
        chatId: -100123,
        payload: { action: "shell" },
        expiresAt: Date.now() - 1000,
      });
      expect(sib).not.toBeNull();

      const expired = store.claimExpiredInteractions(Date.now());
      expect(expired.map((r) => r.opencodeId)).toEqual(["per_2"]);
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
