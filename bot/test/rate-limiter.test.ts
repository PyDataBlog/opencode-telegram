import { describe, expect, test } from "bun:test";
import {
  computeDynamicEditIntervalMs,
  SupergroupRateLimiter,
} from "../src/rate-limiter.ts";

describe("SupergroupRateLimiter", () => {
  test("dynamic edit cadence scales with active streaming topics", () => {
    expect(computeDynamicEditIntervalMs(1)).toBe(4500);
    expect(computeDynamicEditIntervalMs(2)).toBe(9000);
    expect(computeDynamicEditIntervalMs(3)).toBe(13500);
  });

  test("coalesces superseded P1 drafts by key and prioritizes P0", async () => {
    const limiter = new SupergroupRateLimiter({
      maxPerMinute: 600,
      burst: 5,
      p0Reserve: 1,
    });
    const order: string[] = [];

    const p1First = limiter.enqueueP1("draft:10", async () => {
      order.push("p1-first");
      return "first";
    });
    const p1Second = limiter.enqueueP1("draft:10", async () => {
      order.push("p1-second");
      return "second";
    });
    const p0 = limiter.enqueueP0(async () => {
      order.push("p0");
      return "control";
    });

    const [r1, r2, r0] = await Promise.all([p1First, p1Second, p0]);
    limiter.close();

    expect(r1).toBeUndefined();
    expect(r2).toBe("second");
    expect(r0).toBe("control");
    expect(order[0]).toBe("p0");
  });

  test("drops stale P1 draft on 429 instead of throwing", async () => {
    const limiter = new SupergroupRateLimiter({
      maxPerMinute: 600,
      burst: 5,
      p0Reserve: 1,
    });

    const res = await limiter.enqueueP1("draft:99", async () => {
      throw { parameters: { retry_after: 1 } };
    });
    limiter.close();

    expect(res).toBeUndefined();
  });
});
