import { marked, type Token, type Tokens } from "marked";
import { redactSecrets } from "./validation.ts";

export const TELEGRAM_SAFE_CHUNK_LIMIT = 3800;

export function escapeHtml(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

function escapeAttr(text: string): string {
  return escapeHtml(text).replaceAll('"', "&quot;");
}

export function closeDanglingCodeFence(markdown: string): string {
  const fenceMatches = markdown.match(/^[ \t]*```/gm);
  if (fenceMatches && fenceMatches.length % 2 === 1) {
    return `${markdown}\n\`\`\``;
  }
  return markdown;
}

function renderInlineTokens(tokens: readonly Token[] | undefined): string {
  if (!tokens) return "";
  let out = "";
  for (const token of tokens) {
    switch (token.type) {
      case "text": {
        const t = token as Tokens.Text;
        out += t.tokens ? renderInlineTokens(t.tokens) : escapeHtml(t.text);
        break;
      }
      case "escape":
        out += escapeHtml((token as Tokens.Escape).text);
        break;
      case "codespan":
        out += `<code>${escapeHtml((token as Tokens.Codespan).text)}</code>`;
        break;
      case "strong":
        out += `<b>${renderInlineTokens((token as Tokens.Strong).tokens)}</b>`;
        break;
      case "em":
        out += `<i>${renderInlineTokens((token as Tokens.Em).tokens)}</i>`;
        break;
      case "del":
        out += `<s>${renderInlineTokens((token as Tokens.Del).tokens)}</s>`;
        break;
      case "br":
        out += "\n";
        break;
      case "link": {
        const l = token as Tokens.Link;
        const href = l.href.trim();
        const label = renderInlineTokens(l.tokens) || escapeHtml(href);
        if (/^https?:\/\//i.test(href)) {
          out += `<a href="${escapeAttr(href)}">${label}</a>`;
        } else {
          out += label;
        }
        break;
      }
      case "image": {
        const img = token as Tokens.Image;
        out += escapeHtml(img.text || img.href);
        break;
      }
      default:
        out += escapeHtml(token.raw ?? "");
        break;
    }
  }
  return out;
}

function renderBlockTokens(tokens: readonly Token[]): string {
  const blocks: string[] = [];

  for (const token of tokens) {
    switch (token.type) {
      case "space":
        break;
      case "heading": {
        const h = token as Tokens.Heading;
        blocks.push(`<b>${renderInlineTokens(h.tokens)}</b>`);
        break;
      }
      case "paragraph": {
        const p = token as Tokens.Paragraph;
        blocks.push(renderInlineTokens(p.tokens));
        break;
      }
      case "code": {
        const c = token as Tokens.Code;
        const lang = (c.lang ?? "").trim().replace(/[^a-zA-Z0-9_+-]/g, "");
        const openTag = lang
          ? `<pre><code class="language-${lang}">`
          : "<pre><code>";
        blocks.push(`${openTag}${escapeHtml(c.text)}</code></pre>`);
        break;
      }
      case "blockquote": {
        const bq = token as Tokens.Blockquote;
        const inner = renderBlockTokens(bq.tokens);
        blocks.push(`<blockquote>${inner}</blockquote>`);
        break;
      }
      case "list": {
        const list = token as Tokens.List;
        const lines: string[] = [];
        list.items.forEach((item, idx) => {
          const prefix = list.ordered
            ? `${Number(list.start || 1) + idx}. `
            : "• ";
          const text = renderBlockTokens(item.tokens).replace(/\n+/g, "\n  ");
          lines.push(`${prefix}${text}`);
        });
        blocks.push(lines.join("\n"));
        break;
      }
      case "hr":
        blocks.push("────────");
        break;
      case "table": {
        const tbl = token as Tokens.Table;
        const rows = [
          tbl.header.map((c) => c.text).join(" | "),
          tbl.header.map(() => "---").join(" | "),
          ...tbl.rows.map((r) => r.map((c) => c.text).join(" | ")),
        ];
        blocks.push(`<pre><code>${escapeHtml(rows.join("\n"))}</code></pre>`);
        break;
      }
      case "html":
        blocks.push(escapeHtml((token as Tokens.HTML).text.trim()));
        break;
      default:
        if (token.raw?.trim()) {
          blocks.push(escapeHtml(token.raw.trim()));
        }
        break;
    }
  }

  return blocks.filter((b) => b.length > 0).join("\n\n");
}

export function markdownToTelegramHtml(
  markdown: string,
  options: { streaming?: boolean } = {},
): string {
  const safe = redactSecrets(markdown);
  const normalized = options.streaming ? closeDanglingCodeFence(safe) : safe;
  const tokens = marked.lexer(normalized, { gfm: true, breaks: false });
  return renderBlockTokens(tokens);
}

interface OpenTag {
  readonly name: string;
  readonly open: string;
  readonly close: string;
}

const VOID_OR_ENTITY_RE = /<(\/?)([a-zA-Z]+)(?:\s[^>]*)?>|&[a-zA-Z0-9#]+;/g;

/**
 * Splits Telegram HTML into valid chunks capped by visible character length.
 * Preserves HTML entities and cleanly closes/reopens active tags (e.g. <pre><code>)
 * across chunk boundaries.
 */
export function chunkTelegramHtml(
  html: string,
  maxVisibleChars = TELEGRAM_SAFE_CHUNK_LIMIT,
): string[] {
  if (html.length === 0) return [""];

  const chunks: string[] = [];
  let openTags: OpenTag[] = [];
  let current = "";
  let visibleCount = 0;

  const flush = () => {
    if (current.length === 0) return;
    const closers = [...openTags]
      .reverse()
      .map((t) => t.close)
      .join("");
    chunks.push(current + closers);
    current = openTags.map((t) => t.open).join("");
    visibleCount = 0;
  };

  const appendPlainText = (segment: string) => {
    let remaining = segment;
    while (remaining.length > 0) {
      const spaceLeft = maxVisibleChars - visibleCount;
      if (spaceLeft <= 0) {
        flush();
        continue;
      }
      if (remaining.length <= spaceLeft) {
        current += remaining;
        visibleCount += remaining.length;
        break;
      }

      // Prefer splitting on a newline or space within the available window
      let splitAt = remaining.lastIndexOf("\n", spaceLeft);
      if (splitAt <= Math.floor(spaceLeft * 0.4)) {
        const spaceIdx = remaining.lastIndexOf(" ", spaceLeft);
        if (spaceIdx > Math.floor(spaceLeft * 0.4)) {
          splitAt = spaceIdx;
        }
      }
      if (splitAt <= 0) {
        splitAt = spaceLeft;
      }

      current += remaining.slice(0, splitAt);
      visibleCount += splitAt;
      remaining = remaining.slice(splitAt).replace(/^\n/, "");
      flush();
    }
  };

  let cursor = 0;
  for (const match of html.matchAll(VOID_OR_ENTITY_RE)) {
    const idx = match.index ?? 0;
    if (idx > cursor) {
      appendPlainText(html.slice(cursor, idx));
    }

    const token = match[0];
    if (token.startsWith("&")) {
      if (visibleCount + 1 > maxVisibleChars) {
        flush();
      }
      current += token;
      visibleCount += 1;
    } else {
      const isClose = match[1] === "/";
      const tagName = (match[2] ?? "").toLowerCase();
      if (isClose) {
        const pos = openTags.findLastIndex((t) => t.name === tagName);
        if (pos !== -1) {
          openTags = openTags.slice(0, pos);
        }
        current += token;
      } else {
        current += token;
        openTags.push({
          name: tagName,
          open: token,
          close: `</${tagName}>`,
        });
      }
    }

    cursor = idx + token.length;
  }

  if (cursor < html.length) {
    appendPlainText(html.slice(cursor));
  }

  if (current.length > 0 || chunks.length === 0) {
    const closers = [...openTags]
      .reverse()
      .map((t) => t.close)
      .join("");
    chunks.push(current + closers);
  }

  return chunks;
}

export function stripHtmlToPlain(html: string): string {
  return html
    .replace(/<[^>]+>/g, "")
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&quot;", '"')
    .replaceAll("&amp;", "&");
}
