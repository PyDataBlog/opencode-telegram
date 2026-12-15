export type LanePriority = "P0" | "P1";

export interface RateLimiterOptions {
  /** Max outbound calls per minute across the entire supergroup (default 16, safely below Telegram's ~20/min wall). */
  readonly maxPerMinute?: number;
  /** Burst capacity (default 5). */
  readonly burst?: number;
  /** Minimum tokens reserved for P0 control plane so P1 drafts never starve approvals. */
  readonly p0Reserve?: number;
  /** Clock injection for deterministic tests. */
  readonly now?: () => number;
}

interface QueuedTask<T> {
  readonly priority: LanePriority;
  readonly key?: string;
  readonly fn: () => Promise<T>;
  readonly resolve: (value: T | undefined) => void;
  readonly reject: (reason: unknown) => void;
}

export function computeDynamicEditIntervalMs(
  activeStreamingTopics: number,
): number {
  const count = Math.max(1, activeStreamingTopics);
  return Math.max(4000, count * 4500);
}

export function extractRetryAfterSeconds(error: unknown): number | undefined {
  if (!error || typeof error !== "object") return undefined;
  const record = error as Record<string, unknown>;
  const params = record.parameters as Record<string, unknown> | undefined;
  if (params && typeof params.retry_after === "number") {
    return params.retry_after;
  }
  if (typeof record.retry_after === "number") {
    return record.retry_after;
  }
  return undefined;
}

/**
 * Per-supergroup token bucket with two priority lanes:
 * - P0 (control plane): approvals, forms, final replies, command acks — never dropped, retries on 429 up to 30s.
 * - P1 (streaming drafts): coalesced by key, droppable on 429 so stale edits never pile up.
 */
export class SupergroupRateLimiter {
  private readonly refillPerMs: number;
  private readonly burst: number;
  private readonly p0Reserve: number;
  private readonly now: () => number;

  private tokens: number;
  private lastRefillAt: number;
  private p1PausedUntil = 0;
  private p0PausedUntil = 0;

  private readonly p0Queue: QueuedTask<unknown>[] = [];
  private readonly p1Queue: QueuedTask<unknown>[] = [];
  private timer: ReturnType<typeof setTimeout> | undefined;
  private pumping = false;
  private closed = false;

  constructor(options: RateLimiterOptions = {}) {
    const maxPerMinute = options.maxPerMinute ?? 16;
    this.refillPerMs = maxPerMinute / 60_000;
    this.burst = options.burst ?? 5;
    this.p0Reserve = options.p0Reserve ?? 2;
    this.now = options.now ?? (() => Date.now());
    this.tokens = this.burst;
    this.lastRefillAt = this.now();
  }

  enqueueP0<T>(fn: () => Promise<T>): Promise<T> {
    if (this.closed) {
      return Promise.reject(new Error("Rate limiter is closed"));
    }
    return new Promise<T>((resolve, reject) => {
      this.p0Queue.push({
        priority: "P0",
        fn,
        resolve: resolve as (v: unknown) => void,
        reject,
      });
      this.schedulePump();
    });
  }

  /**
   * Enqueues a droppable P1 edit coalesced by `key`.
   * Returns `undefined` if superseded by a newer draft or dropped on a 429.
   */
  enqueueP1<T>(key: string, fn: () => Promise<T>): Promise<T | undefined> {
    if (this.closed) {
      return Promise.resolve(undefined);
    }
    // Supersede any queued P1 edit for the same key
    const existingIdx = this.p1Queue.findIndex((item) => item.key === key);
    if (existingIdx !== -1) {
      const [stale] = this.p1Queue.splice(existingIdx, 1);
      stale?.resolve(undefined);
    }

    return new Promise<T | undefined>((resolve, reject) => {
      this.p1Queue.push({
        priority: "P1",
        key,
        fn,
        resolve: resolve as (v: unknown) => void,
        reject,
      });
      this.schedulePump();
    });
  }

  close(): void {
    this.closed = true;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    while (this.p1Queue.length > 0) {
      this.p1Queue.shift()?.resolve(undefined);
    }
    while (this.p0Queue.length > 0) {
      this.p0Queue.shift()?.reject(new Error("Rate limiter closed"));
    }
  }

  private refill(): void {
    const current = this.now();
    const elapsed = Math.max(0, current - this.lastRefillAt);
    this.tokens = Math.min(this.burst, this.tokens + elapsed * this.refillPerMs);
    this.lastRefillAt = current;
  }

  private schedulePump(delayMs = 0): void {
    if (this.closed || this.pumping) return;
    if (this.timer) {
      clearTimeout(this.timer);
    }
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.pump();
    }, delayMs);
  }

  private async pump(): Promise<void> {
    if (this.pumping || this.closed) return;
    this.pumping = true;

    try {
      while (!this.closed) {
        this.refill();
        const current = this.now();

        if (this.p0Queue.length > 0) {
          if (current < this.p0PausedUntil) {
            this.schedulePump(this.p0PausedUntil - current);
            return;
          }
          if (this.tokens < 1) {
            const waitMs = Math.ceil((1 - this.tokens) / this.refillPerMs);
            this.schedulePump(waitMs);
            return;
          }
          this.tokens -= 1;
          const task = this.p0Queue.shift()!;
          await this.runP0(task);
          continue;
        }

        if (this.p1Queue.length > 0) {
          if (current < this.p1PausedUntil) {
            this.schedulePump(this.p1PausedUntil - current);
            return;
          }
          const needed = this.p0Reserve + 1;
          if (this.tokens < needed) {
            const waitMs = Math.ceil((needed - this.tokens) / this.refillPerMs);
            this.schedulePump(waitMs);
            return;
          }
          this.tokens -= 1;
          const task = this.p1Queue.shift()!;
          await this.runP1(task);
          continue;
        }

        return;
      }
    } finally {
      this.pumping = false;
      if (!this.closed && (this.p0Queue.length > 0 || this.p1Queue.length > 0)) {
        if (!this.timer) {
          this.schedulePump(50);
        }
      }
    }
  }

  private async runP0(task: QueuedTask<unknown>, attempt = 0): Promise<void> {
    try {
      const result = await task.fn();
      task.resolve(result);
    } catch (err) {
      const retryAfter = extractRetryAfterSeconds(err);
      if (retryAfter !== undefined && attempt < 2 && retryAfter <= 30) {
        const waitMs = (retryAfter + 1) * 1000;
        this.p0PausedUntil = Math.max(this.p0PausedUntil, this.now() + waitMs);
        this.p1PausedUntil = Math.max(this.p1PausedUntil, this.now() + waitMs);
        await Bun.sleep(waitMs);
        await this.runP0(task, attempt + 1);
        return;
      }
      task.reject(err);
    }
  }

  private async runP1(task: QueuedTask<unknown>): Promise<void> {
    try {
      const result = await task.fn();
      task.resolve(result);
    } catch (err) {
      const retryAfter = extractRetryAfterSeconds(err);
      if (retryAfter !== undefined) {
        // Drop stale P1 draft and pause P1 lane so P0 keeps priority
        const waitMs = (retryAfter + 1) * 1000;
        this.p1PausedUntil = Math.max(this.p1PausedUntil, this.now() + waitMs);
        task.resolve(undefined);
        return;
      }
      task.reject(err);
    }
  }
}
