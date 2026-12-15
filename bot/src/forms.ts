import type { OpenCodeClient } from "@opencode/client";
import { InlineKeyboard, type Context } from "grammy";
import { escapeHtml } from "./format.ts";
import { isAlreadySettledError } from "./opencode.ts";
import type { BotStore, PendingInteraction } from "./store.ts";

interface FormPayload {
  readonly title: string;
  readonly fields: readonly Record<string, unknown>[];
  fieldIndex: number;
  answers: Record<string, string | number | boolean | string[]>;
  selectedMulti: string[];
}

export interface FormWizardHost {
  readonly allowedChatId: number;
  readonly permissionTtlMs: number;
  readonly client: OpenCodeClient;
  readonly store: BotStore;
  sendP0(
    threadId: number | undefined,
    html: string,
    replyMarkup?: InlineKeyboard,
  ): Promise<number>;
  editP0(
    messageId: number,
    html: string,
    replyMarkup?: InlineKeyboard,
  ): Promise<void>;
  clearButtons(row: PendingInteraction, note: string): Promise<void>;
  sendError(
    threadId: number | undefined,
    label: string,
    err: unknown,
  ): Promise<void>;
}

function resolveOptionValue(
  field: Record<string, unknown>,
  rawIndex: string,
): string | undefined {
  const idx = Number(rawIndex);
  const options = Array.isArray(field.options)
    ? (field.options as Array<Record<string, unknown>>)
    : [];
  const opt = options[idx];
  if (!opt) return undefined;
  return String(opt.value ?? opt.label ?? idx);
}

/**
 * Stateful multi-step Telegram wizard supporting all 6 OpenCode V2 Form.Field variants
 * (`string`, `boolean`, `number`, `integer`, `multiselect`, `external`).
 */
export class FormWizard {
  private readonly host: FormWizardHost;

  constructor(host: FormWizardHost) {
    this.host = host;
  }

  async present(form: {
    id: string;
    sessionID: string;
    title: string;
    fields: readonly Record<string, unknown>[];
  }): Promise<void> {
    const topic = this.host.store.getTopicBySession(form.sessionID);
    if (!topic) return;

    const payload: FormPayload = {
      title: form.title,
      fields: form.fields.filter((f) => f.hidden !== true),
      fieldIndex: 0,
      answers: {},
      selectedMulti: [],
    };

    const row = this.host.store.insertInteractionIfNew({
      kind: "form",
      opencodeId: form.id,
      sessionId: form.sessionID,
      threadId: topic.threadId,
      chatId: this.host.allowedChatId,
      payload,
      expiresAt: Date.now() + this.host.permissionTtlMs,
    });
    if (!row) return;

    this.host.store.setActiveForm(topic.threadId, row.shortId);
    await this.renderStep(row, payload);
  }

  async handleCallback(
    ctx: Context,
    shortId: string,
    action: string,
  ): Promise<void> {
    const row = this.host.store.getInteractionByShortId(shortId);
    if (!row || row.status !== "pending") {
      await ctx.answerCallbackQuery({ text: "Form already settled" });
      return;
    }

    if (action === "cancel") {
      const claimed = this.host.store.claimInteraction(shortId, "cancel");
      if (!claimed) {
        await ctx.answerCallbackQuery({ text: "Already handled" });
        return;
      }
      await ctx.answerCallbackQuery({ text: "Cancelling…" });
      this.host.store.setActiveForm(row.threadId, null);
      await this.host.client.session.form
        .cancel({
          sessionID: row.sessionId,
          formID: row.opencodeId,
          message: "Cancelled via Telegram",
        })
        .catch((err) => {
          if (!isAlreadySettledError(err)) throw err;
        });
      this.host.store.markInteractionStatus(shortId, "resolved", "cancel");
      await this.host.clearButtons(row, "Form cancelled.");
      return;
    }

    const payload = JSON.parse(row.payloadJson) as FormPayload;
    const field = payload.fields[payload.fieldIndex];
    if (!field) {
      await ctx.answerCallbackQuery({ text: "Form finished" });
      return;
    }

    const key = String(field.key ?? `field_${payload.fieldIndex}`);
    const type = String(field.type ?? "string");

    if (type === "boolean") {
      payload.answers[key] = action === "true";
      payload.fieldIndex += 1;
      await ctx.answerCallbackQuery({ text: action === "true" ? "Yes" : "No" });
    } else if (type === "external" && action === "ext_ok") {
      payload.fieldIndex += 1;
      await ctx.answerCallbackQuery({ text: "Continuing…" });
    } else if (type === "multiselect") {
      if (action === "done") {
        payload.answers[key] = [...payload.selectedMulti];
        payload.selectedMulti = [];
        payload.fieldIndex += 1;
        await ctx.answerCallbackQuery({ text: "Selection saved" });
      } else {
        const val = resolveOptionValue(field, action);
        if (val === undefined) {
          await ctx.answerCallbackQuery({ text: "Invalid option" });
          return;
        }
        const existing = payload.selectedMulti.indexOf(val);
        if (existing === -1) payload.selectedMulti.push(val);
        else payload.selectedMulti.splice(existing, 1);
        await ctx.answerCallbackQuery({ text: "Toggled" });
      }
    } else if (type === "string" && Array.isArray(field.options)) {
      const val = resolveOptionValue(field, action);
      if (val === undefined) {
        await ctx.answerCallbackQuery({ text: "Invalid option" });
        return;
      }
      payload.answers[key] = val;
      payload.fieldIndex += 1;
      await ctx.answerCallbackQuery({ text: "Selected" });
    } else {
      await ctx.answerCallbackQuery({ text: "Reply with text in this topic" });
      return;
    }

    await this.saveAndRender(row, payload);
  }

  async handleTextAnswer(
    threadId: number,
    shortId: string,
    text: string,
  ): Promise<boolean> {
    const row = this.host.store.getInteractionByShortId(shortId);
    if (!row || row.status !== "pending") {
      this.host.store.setActiveForm(threadId, null);
      return false;
    }

    const payload = JSON.parse(row.payloadJson) as FormPayload;
    const field = payload.fields[payload.fieldIndex];
    if (!field) {
      this.host.store.setActiveForm(threadId, null);
      return false;
    }

    const key = String(field.key ?? `field_${payload.fieldIndex}`);
    const type = String(field.type ?? "string");

    if (type === "integer" || type === "number") {
      const num = Number(text.trim());
      if (
        !Number.isFinite(num) ||
        (type === "integer" && !Number.isInteger(num))
      ) {
        await this.host.sendP0(
          threadId,
          `Expected a valid ${type}; please try again.`,
        );
        return true;
      }
      payload.answers[key] = num;
    } else if (type === "boolean") {
      const norm = text.trim().toLowerCase();
      if (norm === "yes" || norm === "true" || norm === "y") {
        payload.answers[key] = true;
      } else if (norm === "no" || norm === "false" || norm === "n") {
        payload.answers[key] = false;
      } else {
        await this.host.sendP0(threadId, "Reply yes/no or tap a button.");
        return true;
      }
    } else if (type === "multiselect") {
      payload.answers[key] = text
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
    } else {
      payload.answers[key] = text;
    }

    payload.fieldIndex += 1;
    await this.saveAndRender(row, payload);
    return true;
  }

  private async saveAndRender(
    row: PendingInteraction,
    payload: FormPayload,
  ): Promise<void> {
    this.host.store.updateInteractionPayload(row.shortId, payload);
    await this.renderStep(row, payload);
  }

  private async renderStep(
    row: PendingInteraction,
    payload: FormPayload,
  ): Promise<void> {
    const field = payload.fields[payload.fieldIndex];
    if (!field) {
      await this.submit(row, payload);
      return;
    }

    const type = String(field.type ?? "string");
    const label = String(field.title ?? field.label ?? field.key ?? "Input");
    const description =
      typeof field.description === "string"
        ? `\n<i>${escapeHtml(field.description)}</i>`
        : "";
    const stepText = `(${payload.fieldIndex + 1}/${payload.fields.length})`;

    const kb = new InlineKeyboard();
    let promptHint = "";

    if (type === "boolean") {
      kb.text("Yes", `f:${row.shortId}:true`)
        .text("No", `f:${row.shortId}:false`)
        .row();
    } else if (type === "external" && typeof field.url === "string") {
      kb.url("Open Link", field.url).row();
      kb.text("Continue", `f:${row.shortId}:ext_ok`).row();
    } else if (
      (type === "string" || type === "multiselect") &&
      Array.isArray(field.options)
    ) {
      const options = field.options as Array<Record<string, unknown>>;
      options.slice(0, 12).forEach((opt, idx) => {
        const optLabel = String(opt.label ?? opt.value ?? idx);
        const optVal = String(opt.value ?? optLabel);
        const selected =
          type === "multiselect" && payload.selectedMulti.includes(optVal);
        kb.text(
          `${selected ? "☑️ " : ""}${optLabel.slice(0, 40)}`,
          `f:${row.shortId}:${idx}`,
        ).row();
      });
      if (type === "multiselect") {
        kb.text("✅ Submit Selection", `f:${row.shortId}:done`).row();
      }
      if (field.custom === true) {
        promptHint = "\n<i>Or reply with a custom text message.</i>";
      }
    } else {
      promptHint = `\n<i>Reply with a ${escapeHtml(type)} value in this topic.</i>`;
    }

    kb.text("❌ Cancel", `f:${row.shortId}:cancel`);

    const html = `📝 <b>${escapeHtml(payload.title)}</b> ${stepText}\n<b>${escapeHtml(label)}</b>${description}${promptHint}`;

    if (row.messageId) {
      await this.host.editP0(row.messageId, html, kb);
    } else {
      const msgId = await this.host.sendP0(row.threadId, html, kb);
      this.host.store.setInteractionMessageId(row.shortId, msgId);
    }
  }

  private async submit(
    row: PendingInteraction,
    payload: FormPayload,
  ): Promise<void> {
    const claimed = this.host.store.claimInteraction(row.shortId, "submit");
    if (!claimed) return;
    this.host.store.setActiveForm(row.threadId, null);

    try {
      await this.host.client.session.form.reply({
        sessionID: row.sessionId,
        formID: row.opencodeId,
        answer: payload.answers,
      });
      this.host.store.markInteractionStatus(row.shortId, "resolved", "submit");
      await this.host.clearButtons(claimed, "✅ Response submitted.");
    } catch (err) {
      if (isAlreadySettledError(err)) {
        this.host.store.markInteractionStatus(
          row.shortId,
          "resolved",
          "already_settled",
        );
        await this.host.clearButtons(claimed, "Form already settled.");
        return;
      }
      this.host.store.revertClaimToPending(row.shortId);
      this.host.store.setActiveForm(row.threadId, row.shortId);
      await this.host.sendError(row.threadId, "Form submit failed", err);
    }
  }
}
