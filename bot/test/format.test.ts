import { describe, expect, test } from "bun:test";
import {
  chunkTelegramHtml,
  closeDanglingCodeFence,
  markdownToTelegramHtml,
} from "../src/format.ts";

describe("format", () => {
  test("closes dangling code fences during streaming", () => {
    const raw = "Here is code:\n```ts\nconst x = 1;";
    expect(closeDanglingCodeFence(raw)).toEndWith("```");
    const html = markdownToTelegramHtml(raw, { streaming: true });
    expect(html).toContain('<pre><code class="language-ts">');
    expect(html).toContain("</code></pre>");
  });

  test("escapes HTML and redacts tokens when rendering markdown", () => {
    const html = markdownToTelegramHtml(
      "Use `<tag>` with ghp_1234567890abcdefghijklmnop",
    );
    expect(html).toContain("<code>&lt;tag&gt;</code>");
    expect(html).not.toContain("ghp_1234567890");
    expect(html).toContain("[REDACTED]");
  });

  test("chunkTelegramHtml cleanly closes and reopens <pre><code> across chunks", () => {
    const code = Array.from({ length: 120 }, (_, i) => `line_${i}_payload_data`).join("\n");
    const html = `<pre><code class="language-rust">${code}</code></pre>`;
    const chunks = chunkTelegramHtml(html, 400);

    expect(chunks.length).toBeGreaterThan(2);
    for (const chunk of chunks) {
      expect(chunk).toStartWith('<pre><code class="language-rust">');
      expect(chunk).toEndWith("</code></pre>");
    }
  });
});
