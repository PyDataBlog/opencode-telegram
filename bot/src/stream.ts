import {
  chunkTelegramHtml,
  escapeHtml,
  markdownToTelegramHtml,
  stripHtmlToPlain,
} from "./format.ts";
import {
  computeDynamicEditIntervalMs,
  type SupergroupRateLimiter,
} from "./rate-limiter.ts";
import { redactSecrets } from "./validation.ts";

export interface StreamTransport {
  sendHtml(threadId: number, html: string): Promise<number>;
  editHtml(threadId: number, messageId: number, html: string): Promise<void>;
}

interface TopicStreamState {
  text: string;
  activeMessageId: number | undefined;
  activeMessageStartOffset: number;
  lastSentHtml: string;
  lastEditAt: number;
  currentTool: string | undefined;
  toolsCompleted: number;
  dirty: boolean;
  timer: ReturnType<typeof setTimeout> | undefined;
  flushing: boolean;
}

const ROLLOVER_CHAR_THRESHOLD = 3500;

/**
 * Coalesces per-topic streaming deltas and tool statuses behind the shared
 * supergroup rate limiter so concurrent topics never trigger Telegram 429 storms.
 */
export class TopicStreamManager {
  private readonly states = new Map<number, TopicStreamState>();
  private readonly limiter: SupergroupRateLimiter;
  private readonly transport: StreamTransport;

  constructor(limiter: SupergroupRateLimiter, transport: StreamTransport) {
    this.limiter = limiter;
    this.transport = transport;
  }

  get activeCount(): number {
    return this.states.size;
  }

  hasActiveStream(threadId: number): boolean {
    return this.states.has(threadId);
  }

  appendDelta(threadId: number, delta: string): void {
    const state = this.ensureState(threadId);
    state.text += delta;
    state.dirty = true;
    this.scheduleFlush(threadId, state);
  }

  setEndedText(threadId: number, text: string): void {
    const state = this.ensureState(threadId);
    if (text.length > state.text.length) {
      state.text = text;
      state.dirty = true;
    }
  }

  recordToolStart(threadId: number, toolName: string): void {
    const state = this.ensureState(threadId);
    state.currentTool = toolName;
    state.dirty = true;
    this.scheduleFlush(threadId, state);
  }

  recordToolFinish(threadId: number, _toolName: string, _ok: boolean): void {
    const state = this.ensureState(threadId);
    state.currentTool = undefined;
    state.toolsCompleted += 1;
    state.dirty = true;
    this.scheduleFlush(threadId, state);
  }

  async finalize(threadId: number, notice?: string): Promise<void> {
    const state = this.states.get(threadId);
    if (!state) {
      if (notice) {
        await this.limiter.enqueueP0(() =>
          this.transport.sendHtml(threadId, escapeHtml(redactSecrets(notice))),
        );
      }
      return;
    }

    if (state.timer) {
      clearTimeout(state.timer);
      state.timer = undefined;
    }
    this.states.delete(threadId);

    const remaining = state.text.slice(state.activeMessageStartOffset).trim();
    const combined = [remaining, notice].filter(Boolean).join("\n\n");
    if (!combined) {
      if (state.activeMessageId !== undefined) {
        const doneNote =
          state.toolsCompleted > 0
            ? `<i>Completed (${state.toolsCompleted} tool calls).</i>`
            : "<i>Done.</i>";
        await this.limiter.enqueueP0(() =>
          this.transport.editHtml(threadId, state.activeMessageId!, doneNote),
        );
      }
      return;
    }

    const html = markdownToTelegramHtml(combined, { streaming: false });
    const chunks = chunkTelegramHtml(html);

    for (let i = 0; i < chunks.length; i++) {
      const chunk = chunks[i]!;
      if (i === 0 && state.activeMessageId !== undefined) {
        if (chunk !== state.lastSentHtml) {
          await this.limiter.enqueueP0(() =>
            this.transport.editHtml(threadId, state.activeMessageId!, chunk),
          );
        }
      } else {
        await this.limiter.enqueueP0(() =>
          this.transport.sendHtml(threadId, chunk),
        );
      }
    }
  }

  private ensureState(threadId: number): TopicStreamState {
    let state = this.states.get(threadId);
    if (!state) {
      state = {
        text: "",
        activeMessageId: undefined,
        activeMessageStartOffset: 0,
        lastSentHtml: "",
        lastEditAt: 0,
        currentTool: undefined,
        toolsCompleted: 0,
        dirty: false,
        timer: undefined,
        flushing: false,
      };
      this.states.set(threadId, state);
    }
    return state;
  }

  private scheduleFlush(threadId: number, state: TopicStreamState): void {
    if (state.timer || state.flushing) return;
    const interval = computeDynamicEditIntervalMs(this.states.size);
    const elapsed = Date.now() - state.lastEditAt;
    const delay =
      state.activeMessageId === undefined
        ? 400
        : Math.max(0, interval - elapsed);

    state.timer = setTimeout(() => {
      state.timer = undefined;
      void this.flushDraft(threadId);
    }, delay);
  }

  private async flushDraft(threadId: number): Promise<void> {
    const state = this.states.get(threadId);
    if (!state || !state.dirty || state.flushing) return;
    state.flushing = true;
    state.dirty = false;

    try {
      const slice = state.text.slice(state.activeMessageStartOffset);

      // Roll over to a fresh message if the active streaming draft grows past threshold
      if (
        state.activeMessageId !== undefined &&
        slice.length > ROLLOVER_CHAR_THRESHOLD
      ) {
        const splitAt = slice.lastIndexOf("\n", ROLLOVER_CHAR_THRESHOLD);
        const cut = splitAt > 1500 ? splitAt : ROLLOVER_CHAR_THRESHOLD;
        const frozenPart = slice.slice(0, cut);
        const frozenHtml =
          chunkTelegramHtml(
            markdownToTelegramHtml(frozenPart, { streaming: true }),
          )[0] ?? escapeHtml(frozenPart);

        await this.limiter.enqueueP0(() =>
          this.transport.editHtml(threadId, state.activeMessageId!, frozenHtml),
        );
        state.activeMessageStartOffset += cut;
        state.activeMessageId = undefined;
        state.lastSentHtml = "";
      }

      const currentSlice = state.text
        .slice(state.activeMessageStartOffset)
        .trim();
      const footer = state.currentTool
        ? `\n\n<i>⏳ ${escapeHtml(state.currentTool)}… (${state.toolsCompleted} done)</i>`
        : state.toolsCompleted > 0
          ? `\n\n<i>⏳ Working… (${state.toolsCompleted} tools done)</i>`
          : "\n\n<i>⏳ Working…</i>";

      const bodyHtml = currentSlice
        ? (chunkTelegramHtml(
            markdownToTelegramHtml(currentSlice, { streaming: true }),
            3600,
          )[0] ?? escapeHtml(currentSlice))
        : "";
      const draftHtml = `${bodyHtml}${footer}`.trim();

      if (draftHtml === state.lastSentHtml) return;

      if (state.activeMessageId === undefined) {
        const msgId = await this.limiter.enqueueP1(
          `draft:${threadId}`,
          () => this.transport.sendHtml(threadId, draftHtml),
        );
        if (typeof msgId === "number") {
          state.activeMessageId = msgId;
          state.lastSentHtml = draftHtml;
          state.lastEditAt = Date.now();
        }
      } else {
        const updated = await this.limiter.enqueueP1(
          `draft:${threadId}`,
          async () => {
            await this.transport.editHtml(
              threadId,
              state.activeMessageId!,
              draftHtml,
            );
            return true;
          },
        );
        if (updated) {
          state.lastSentHtml = draftHtml;
          state.lastEditAt = Date.now();
        }
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (!msg.includes("message is not modified")) {
        console.warn(`[stream:${threadId}] draft update failed:`, msg);
      }
    } finally {
      state.flushing = false;
      if (state.dirty && this.states.has(threadId)) {
        this.scheduleFlush(threadId, state);
      }
    }
  }

  closeAll(): void {
    for (const state of this.states.values()) {
      if (state.timer) clearTimeout(state.timer);
    }
    this.states.clear();
  }
}

export function isTelegramParseEntityError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /can't parse entities/i.test(msg);
}

export { stripHtmlToPlain };
