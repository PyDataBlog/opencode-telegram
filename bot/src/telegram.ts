import type { OpenCodeClient } from "@opencode/client";
import { Bot, InlineKeyboard, InputFile, type Context } from "grammy";
import type { BotConfig } from "./config.ts";
import { chunkTelegramHtml, escapeHtml, stripHtmlToPlain } from "./format.ts";
import { FormWizard } from "./forms.ts";
import type { RepoJobQueue } from "./jobs.ts";
import {
  formatError,
  isAlreadySettledError,
  isWorktreeForceRequired,
  type EventHandlers,
} from "./opencode.ts";
import type { SupergroupRateLimiter } from "./rate-limiter.ts";
import type { BotStore, PendingInteraction, TopicRecord } from "./store.ts";
import { TopicStreamManager } from "./stream.ts";
import {
  buildHardenedCloneCommand,
  buildWorktreeParentDir,
  extractDeviceCode,
  parseCloneTarget,
  redactSecrets,
  sanitizeTaskSlug,
  validateBranchName,
  validateRepoName,
} from "./validation.ts";

interface ForceDonePayload {
  readonly projectId: string;
  readonly directory: string;
}

function isSensitivePermission(action: string): boolean {
  return (
    action === "shell" ||
    action.startsWith("github_") ||
    action === "external_directory"
  );
}

function isTelegramParseEntityError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /can't parse entities/i.test(msg);
}

/**
 * Omit message_thread_id for General topic (undefined / 1); Telegram rejects thread_id: 1.
 */
function threadOpt(threadId: number | undefined): {
  message_thread_id?: number;
} {
  return threadId && threadId > 1 ? { message_thread_id: threadId } : {};
}

export class TelegramController implements EventHandlers {
  readonly bot: Bot;
  readonly streams: TopicStreamManager;
  private readonly config: BotConfig;
  private readonly client: OpenCodeClient;
  private readonly store: BotStore;
  private readonly limiter: SupergroupRateLimiter;
  private readonly jobs: RepoJobQueue;
  private readonly forms: FormWizard;

  constructor(deps: {
    config: BotConfig;
    client: OpenCodeClient;
    store: BotStore;
    limiter: SupergroupRateLimiter;
    jobs: RepoJobQueue;
  }) {
    this.config = deps.config;
    this.client = deps.client;
    this.store = deps.store;
    this.limiter = deps.limiter;
    this.jobs = deps.jobs;
    this.bot = new Bot(this.config.telegramBotToken);

    this.streams = new TopicStreamManager(this.limiter, {
      sendHtml: (threadId, html) => this.sendHtmlDirect(threadId, html),
      editHtml: (messageId, html) => this.editHtmlDirect(messageId, html),
    });

    this.forms = new FormWizard({
      allowedChatId: this.config.allowedChatId,
      permissionTtlMs: this.config.permissionTtlMs,
      client: this.client,
      store: this.store,
      sendP0: (threadId, html, kb) => this.sendP0(threadId, html, kb),
      editP0: (msgId, html, kb) => this.editP0(msgId, html, kb),
      clearButtons: (row, note) => this.clearButtons(row, note),
      sendError: (threadId, label, err) => this.sendError(threadId, label, err),
    });

    this.registerMiddleware();
    this.registerCommands();
    this.registerCallbacks();
    this.registerMessageHandler();
  }

  async verifySetup(): Promise<void> {
    const me = await this.bot.api.getMe();
    if (!me.can_read_all_group_messages) {
      console.warn(
        "[telegram] Bot privacy mode appears enabled; disable /setprivacy in @BotFather if non-command messages are missed.",
      );
    }

    const chat = await this.bot.api.getChat(this.config.allowedChatId);
    if (!("is_forum" in chat) || !chat.is_forum) {
      throw new Error(
        `Configured chat ${this.config.allowedChatId} does not have Forum Topics enabled.`,
      );
    }

    const member = await this.bot.api.getChatMember(
      this.config.allowedChatId,
      me.id,
    );
    if (
      member.status !== "administrator" ||
      !("can_manage_topics" in member) ||
      !member.can_manage_topics
    ) {
      throw new Error(
        "Bot must be an Administrator with 'Manage Topics' (can_manage_topics) enabled.",
      );
    }
  }

  private registerMiddleware(): void {
    // Gate EVERY update on BOTH allowed user ID and allowed supergroup chat ID
    this.bot.use(async (ctx, next) => {
      const fromId = ctx.from?.id;
      const chatId = ctx.chat?.id ?? ctx.callbackQuery?.message?.chat?.id;
      if (
        fromId !== this.config.allowedUserId ||
        chatId !== this.config.allowedChatId
      ) {
        if (this.config.debug) {
          console.debug(
            `[telegram] dropped update from user=${String(fromId)} chat=${String(chatId)}`,
          );
        }
        return;
      }

      // Ignore edited messages and forum service messages
      if (ctx.editedMessage) return;
      const msg = ctx.message;
      if (
        msg &&
        ("forum_topic_created" in msg ||
          "forum_topic_closed" in msg ||
          "forum_topic_reopened" in msg ||
          "forum_topic_edited" in msg ||
          "general_forum_topic_hidden" in msg ||
          "general_forum_topic_unhidden" in msg)
      ) {
        return;
      }

      await next();
    });

    this.bot.catch((err) => {
      console.error("[telegram] handler error:", formatError(err.error));
    });
  }

  private registerCommands(): void {
    this.bot.command("help", (ctx) =>
      this.sendP0(
        ctx.message?.message_thread_id,
        [
          "<b>Control Plane (General topic):</b>",
          "• <code>/repos</code> — list cloned repos in /workspaces",
          "• <code>/clone &lt;owner/repo&gt;</code> — clone a GitHub repo",
          "• <code>/task &lt;repo&gt; &lt;slug&gt; [branch]</code> — open a new Topic + worktree + session",
          "• <code>/login copilot</code> — sign in to GitHub Copilot via device OAuth",
          "• <code>/status</code> — show active tasks",
          "",
          "<b>Task Topics:</b>",
          "• Send any message to prompt the agent",
          "• <code>/agent [id]</code> · <code>/model [provider/model]</code>",
          "• <code>/diff</code> · <code>/undo</code> · <code>/compact</code> · <code>/stop</code> · <code>/done</code>",
        ].join("\n"),
      ).then(() => undefined),
    );

    this.bot.command("status", (ctx) => this.cmdStatus(ctx));
    this.bot.command("repos", (ctx) => this.cmdRepos(ctx));
    this.bot.command("login", (ctx) =>
      this.cmdLogin(ctx.message?.message_thread_id, (ctx.match ?? "").trim()),
    );

    this.registerGeneralCommand(
      "clone",
      "Run <code>/clone &lt;owner/repo&gt;</code> in the General topic.",
      (arg) => this.cmdClone(arg),
    );
    this.registerGeneralCommand(
      "task",
      "Create new tasks from the General topic: <code>/task &lt;repo&gt; &lt;slug&gt; [branch]</code>.",
      (arg) => this.cmdTask(arg),
    );

    this.registerTaskCommand("stop", "Interrupt failed", async (topic) => {
      const res = await this.client.session.interrupt({
        sessionID: topic.sessionId,
        resume: false,
      });
      await this.sendP0(
        topic.threadId,
        res.interrupted ? "🛑 Turn interrupted." : "Session was already idle.",
      );
    });

    this.registerTaskCommand("agent", "Agent command failed", (topic, arg) =>
      this.cmdAgent(topic, arg),
    );
    this.registerTaskCommand("model", "Model command failed", (topic, arg) =>
      this.cmdModel(topic, arg),
    );
    this.registerTaskCommand("diff", "Diff failed", (topic) =>
      this.cmdDiff(topic),
    );
    this.registerTaskCommand("compact", "Compact failed", async (topic) => {
      await this.client.session.compact({ sessionID: topic.sessionId });
      await this.sendP0(topic.threadId, "🗜️ Compaction requested.");
    });
    this.registerTaskCommand("undo", "Undo failed", (topic) =>
      this.cmdUndo(topic),
    );
    this.registerTaskCommand("done", "Cleanup failed", (topic) =>
      this.cmdDone(topic),
    );
  }

  private registerGeneralCommand(
    cmd: string,
    wrongTopicMsg: string,
    handler: (arg: string) => Promise<void>,
  ): void {
    this.bot.command(cmd, async (ctx) => {
      const threadId = ctx.message?.message_thread_id;
      if (threadId && threadId > 1) {
        await this.sendP0(threadId, wrongTopicMsg);
        return;
      }
      try {
        await handler((ctx.match ?? "").trim());
      } catch (err) {
        await this.sendError(undefined, `/${cmd} failed`, err);
      }
    });
  }

  private registerTaskCommand(
    cmd: string,
    errorLabel: string,
    handler: (topic: TopicRecord, arg: string) => Promise<void>,
  ): void {
    this.bot.command(cmd, async (ctx) => {
      const threadId = ctx.message?.message_thread_id;
      if (!threadId || threadId <= 1) {
        await this.sendP0(undefined, "Run this command inside a task topic.");
        return;
      }
      const topic = this.store.getTopicByThread(threadId);
      if (!topic) {
        await this.sendP0(
          threadId,
          "No OpenCode session linked to this topic.",
        );
        return;
      }
      try {
        await handler(topic, (ctx.match ?? "").trim());
      } catch (err) {
        await this.sendError(topic.threadId, errorLabel, err);
      }
    });
  }

  private async cmdStatus(ctx: Context): Promise<void> {
    const threadId = ctx.message?.message_thread_id;
    try {
      if (threadId && threadId > 1) {
        const topic = this.store.getTopicByThread(threadId);
        if (!topic) {
          await this.sendP0(
            threadId,
            "No OpenCode session bound to this topic.",
          );
          return;
        }
        const activeMap = await this.client.session.active();
        const busy = Boolean(activeMap[topic.sessionId]);
        await this.sendP0(
          threadId,
          [
            `<b>Task:</b> <code>${escapeHtml(topic.repo)}/${escapeHtml(topic.taskSlug)}</code>`,
            `<b>Session:</b> <code>${escapeHtml(topic.sessionId)}</code> (${busy ? "running" : "idle"})`,
            `<b>Worktree:</b> <code>${escapeHtml(topic.worktreeDir)}</code>`,
          ].join("\n"),
        );
        return;
      }

      const topics = this.store.listActiveTopics();
      const pending = this.store.listPendingInteractions();
      await this.sendP0(
        undefined,
        [
          `<b>Active tasks:</b> ${topics.length}`,
          `<b>Pending interactions:</b> ${pending.length}`,
          ...topics.map(
            (t) =>
              `• <code>${escapeHtml(t.repo)}/${escapeHtml(t.taskSlug)}</code> (topic ${t.threadId})`,
          ),
        ].join("\n"),
      );
    } catch (err) {
      await this.sendError(threadId, "Status failed", err);
    }
  }

  private async cmdRepos(ctx: Context): Promise<void> {
    const threadId = ctx.message?.message_thread_id;
    try {
      const res = await this.client.file.list({
        location: { directory: this.config.workspacesRoot },
      });
      const repos = res.data
        .filter(
          (e) =>
            e.type === "directory" &&
            !e.path.startsWith(".") &&
            e.path !== ".worktrees",
        )
        .map((e) => `• <code>${escapeHtml(e.path)}</code>`);

      await this.sendP0(
        threadId,
        repos.length > 0
          ? `<b>Cloned repositories:</b>\n${repos.join("\n")}`
          : "No repositories cloned yet. Use <code>/clone owner/repo</code>.",
      );
    } catch (err) {
      await this.sendError(threadId, "Failed to list repos", err);
    }
  }

  private async cmdClone(arg: string): Promise<void> {
    let target;
    try {
      target = parseCloneTarget(
        arg,
        this.config.workspacesRoot,
        this.config.allowedGithubOwners,
      );
    } catch (err) {
      await this.sendP0(undefined, escapeHtml(formatError(err)));
      return;
    }

    await this.sendP0(
      undefined,
      `⏳ Cloning <code>${escapeHtml(target.owner)}/${escapeHtml(target.repo)}</code>…`,
    );

    this.jobs.enqueue(target.repo, async () => {
      try {
        const created = await this.client.shell.create({
          location: { directory: this.config.workspacesRoot },
          command: buildHardenedCloneCommand(target),
        });
        const shellId = created.data.id;
        const deadline = Date.now() + 300_000;
        let exitCode: number | null | undefined;
        while (Date.now() < deadline) {
          await Bun.sleep(1500);
          const info = await this.client.shell.get({
            id: shellId,
            location: { directory: this.config.workspacesRoot },
          });
          if (info.data.status !== "running") {
            exitCode = info.data.exit;
            break;
          }
        }
        if (exitCode !== 0) {
          const out = await this.client.shell
            .output({
              id: shellId,
              location: { directory: this.config.workspacesRoot },
            })
            .catch(() => undefined);
          const detail = redactSecrets(out?.data?.output ?? "Clone failed");
          await this.sendP0(
            undefined,
            `❌ Clone failed (exit ${String(exitCode)}):\n<pre><code>${escapeHtml(detail.slice(-1500))}</code></pre>`,
          );
          return;
        }
        const loc = await this.client.location.get({
          location: { directory: target.targetDir },
        });
        await this.sendP0(
          undefined,
          `✅ Cloned <code>${escapeHtml(target.repo)}</code> (project <code>${escapeHtml(loc.project.id.slice(0, 10))}</code>).\nStart a task: <code>/task ${escapeHtml(target.repo)} my-task</code>`,
        );
      } catch (err) {
        await this.sendError(undefined, "Clone error", err);
      }
    });
  }

  private async cmdTask(arg: string): Promise<void> {
    const [rawRepo, rawSlug, rawBranch] = arg.split(/\s+/).filter(Boolean);
    if (!rawRepo || !rawSlug) {
      await this.sendP0(
        undefined,
        "Usage: <code>/task &lt;repo&gt; &lt;slug&gt; [branch]</code>",
      );
      return;
    }

    let repo: string;
    let slug: string;
    let branch: string | undefined;
    let parentDir: string;
    try {
      repo = validateRepoName(rawRepo);
      slug = sanitizeTaskSlug(rawSlug);
      branch = rawBranch ? validateBranchName(rawBranch) : undefined;
      parentDir = buildWorktreeParentDir(this.config.worktreesRoot, repo);
    } catch (err) {
      await this.sendP0(undefined, escapeHtml(formatError(err)));
      return;
    }

    await this.sendP0(
      undefined,
      `⏳ Creating topic &amp; worktree for <code>${escapeHtml(repo)}/${escapeHtml(slug)}</code>…`,
    );

    this.jobs.enqueue(repo, async () => {
      try {
        const loc = await this.client.location.get({
          location: { directory: `${this.config.workspacesRoot}/${repo}` },
        });
        const projectId = loc.project.id;

        const wt = await this.client.worktree.create(
          { projectID: projectId, directory: parentDir, name: slug, branch },
          { signal: AbortSignal.timeout(120_000) },
        );

        const forumTopic = await this.limiter.enqueueP0(() =>
          this.bot.api.createForumTopic(
            this.config.allowedChatId,
            `${repo}: ${slug}`.slice(0, 128),
          ),
        );
        const newThreadId = forumTopic.message_thread_id;

        const session = await this.client.session.create({
          title: `${repo}: ${slug}`,
          location: { directory: wt.directory },
          metadata: {
            telegramChatId: this.config.allowedChatId,
            telegramTopicId: newThreadId,
            projectID: projectId,
            repo,
            taskSlug: slug,
            worktreeDir: wt.directory,
          },
        });

        this.store.upsertTopic({
          threadId: newThreadId,
          sessionId: session.id,
          projectId,
          repo,
          taskSlug: slug,
          worktreeDir: wt.directory,
        });

        await this.sendP0(
          newThreadId,
          [
            `✅ Ready for task <b>${escapeHtml(repo)}/${escapeHtml(slug)}</b>`,
            `• Session: <code>${escapeHtml(session.id)}</code>`,
            `• Worktree: <code>${escapeHtml(wt.directory)}</code>`,
            "Send your first prompt here.",
          ].join("\n"),
        );
      } catch (err) {
        await this.sendError(undefined, "Failed to create task", err);
      }
    });
  }

  private async cmdLogin(
    threadId: number | undefined,
    rawTarget: string,
  ): Promise<void> {
    const target = rawTarget.toLowerCase();
    if (target !== "" && target !== "copilot" && target !== "github-copilot") {
      await this.sendP0(
        threadId,
        "Only <code>/login copilot</code> is supported.",
      );
      return;
    }

    try {
      const integrationId = "github-copilot";
      const info = await this.client.integration.get({
        integrationID: integrationId,
      });
      const oauthMethod = info.data.methods.find((m) => m.type === "oauth");
      if (!oauthMethod) {
        await this.sendP0(
          threadId,
          "No OAuth login method exposed for <code>github-copilot</code>.",
        );
        return;
      }

      const attempt = (
        await this.client.integration.oauth.connect({
          integrationID: integrationId,
          methodID: oauthMethod.id,
        })
      ).data;
      const code = extractDeviceCode(attempt.instructions);
      const kb = new InlineKeyboard().url("Open GitHub Login", attempt.url);
      const html = [
        "<b>GitHub Copilot Device Login</b>",
        code ? `Code: <code>${escapeHtml(code)}</code>` : "",
        escapeHtml(attempt.instructions),
      ]
        .filter(Boolean)
        .join("\n\n");

      const msgId = await this.sendP0(threadId, html, kb);
      void this.pollCopilotOAuth(
        integrationId,
        attempt.attemptID,
        attempt.time.expires,
        threadId,
        msgId,
      );
    } catch (err) {
      await this.sendError(threadId, "Copilot login failed", err);
    }
  }

  private async cmdAgent(topic: TopicRecord, agent: string): Promise<void> {
    if (!agent) {
      const list = await this.client.agent.list({
        location: { directory: topic.worktreeDir },
      });
      const names = list.data.map((a) => `• <code>${escapeHtml(a.id)}</code>`);
      await this.sendP0(
        topic.threadId,
        `<b>Available agents:</b>\n${names.join("\n")}\nUse <code>/agent &lt;id&gt;</code>.`,
      );
      return;
    }
    await this.client.session.switchAgent({
      sessionID: topic.sessionId,
      agent,
    });
    await this.sendP0(
      topic.threadId,
      `Switched agent to <code>${escapeHtml(agent)}</code>.`,
    );
  }

  private async cmdModel(topic: TopicRecord, raw: string): Promise<void> {
    if (!raw) {
      const list = await this.client.model.list({
        location: { directory: topic.worktreeDir },
      });
      const top = list.data
        .slice(0, 20)
        .map(
          (m) => `• <code>${escapeHtml(m.providerID)}/${escapeHtml(m.id)}</code>`,
        );
      await this.sendP0(
        topic.threadId,
        `<b>Models:</b>\n${top.join("\n")}\nUse <code>/model provider/model</code>.`,
      );
      return;
    }
    const slash = raw.indexOf("/");
    if (slash <= 0 || slash === raw.length - 1) {
      await this.sendP0(
        topic.threadId,
        "Format: <code>/model providerID/modelID</code>",
      );
      return;
    }
    await this.client.session.switchModel({
      sessionID: topic.sessionId,
      model: { providerID: raw.slice(0, slash), id: raw.slice(slash + 1) },
    });
    await this.sendP0(
      topic.threadId,
      `Switched model to <code>${escapeHtml(raw)}</code>.`,
    );
  }

  private async cmdDiff(topic: TopicRecord): Promise<void> {
    const files = (
      await this.client.vcs.diff({
        location: { directory: topic.worktreeDir },
        mode: "working",
        context: 3,
      })
    ).data;
    if (files.length === 0) {
      await this.sendP0(topic.threadId, "Working tree is clean.");
      return;
    }
    const combined = redactSecrets(
      files
        .map((f) => `# ${f.file} (+${f.additions}/-${f.deletions})\n${f.patch}`)
        .join("\n\n"),
    );
    if (combined.length > 6000) {
      const doc = new InputFile(
        Buffer.from(combined, "utf8"),
        `${topic.taskSlug}.diff`,
      );
      await this.limiter.enqueueP0(() =>
        this.bot.api.sendDocument(this.config.allowedChatId, doc, {
          ...threadOpt(topic.threadId),
          caption: `Diff for ${topic.repo}/${topic.taskSlug} (${files.length} files)`,
        }),
      );
      return;
    }
    const html = `<blockquote expandable><pre><code class="language-diff">${escapeHtml(combined)}</code></pre></blockquote>`;
    for (const chunk of chunkTelegramHtml(html)) {
      await this.sendP0(topic.threadId, chunk);
    }
  }

  private async cmdUndo(topic: TopicRecord): Promise<void> {
    const messages = await this.client.message.list({
      sessionID: topic.sessionId,
      limit: 10,
    });
    const lastUser = [...messages.data]
      .reverse()
      .find((m) => m.type === "user");
    if (!lastUser) {
      await this.sendP0(topic.threadId, "Nothing to undo in this session.");
      return;
    }
    await this.client.session.revert.stage({
      sessionID: topic.sessionId,
      messageID: lastUser.id,
      files: true,
    });
    await this.client.session.revert.commit({ sessionID: topic.sessionId });
    await this.sendP0(topic.threadId, "↩️ Reverted last turn and files.");
  }

  private async cmdDone(topic: TopicRecord): Promise<void> {
    await this.sendP0(topic.threadId, "⏳ Wrapping up session &amp; worktree…");
    this.store.setTopicStatus(topic.threadId, "closing");

    this.jobs.enqueue(topic.repo, async () => {
      try {
        const active = await this.client.session.active();
        if (active[topic.sessionId]) {
          await this.client.session.interrupt({
            sessionID: topic.sessionId,
            resume: false,
          });
        }
        await this.client.session
          .update({ sessionID: topic.sessionId, archived: true })
          .catch(() => undefined);

        try {
          await this.client.worktree.remove({
            projectID: topic.projectId,
            directory: topic.worktreeDir,
            force: false,
          });
        } catch (err) {
          if (isWorktreeForceRequired(err)) {
            const payload: ForceDonePayload = {
              projectId: topic.projectId,
              directory: topic.worktreeDir,
            };
            const interaction = this.store.insertInteractionIfNew({
              kind: "force_done",
              opencodeId: `done:${topic.threadId}:${Date.now()}`,
              sessionId: topic.sessionId,
              threadId: topic.threadId,
              chatId: this.config.allowedChatId,
              payload,
              expiresAt: Date.now() + 5 * 60_000,
            });
            if (interaction) {
              const kb = new InlineKeyboard()
                .text("⚠️ Force Delete Worktree", `d:${interaction.shortId}:y`)
                .text("Cancel", `d:${interaction.shortId}:n`);
              const msgId = await this.sendP0(
                topic.threadId,
                `⚠️ Worktree <code>${escapeHtml(topic.worktreeDir)}</code> has uncommitted changes. Discard and delete?`,
                kb,
              );
              this.store.setInteractionMessageId(interaction.shortId, msgId);
            }
            return;
          }
          throw err;
        }

        await this.finishClosingTopic(topic.threadId);
      } catch (err) {
        this.store.setTopicStatus(topic.threadId, "active");
        await this.sendError(topic.threadId, "Cleanup failed", err);
      }
    });
  }

  private registerCallbacks(): void {
    this.bot.on("callback_query:data", async (ctx) => {
      const [prefix, shortId, action] = ctx.callbackQuery.data.split(":");
      if (!prefix || !shortId || !action) {
        await ctx.answerCallbackQuery({ text: "Invalid action" });
        return;
      }

      if (prefix === "p") {
        await this.handlePermissionCallback(ctx, shortId, action);
      } else if (prefix === "f") {
        await this.forms.handleCallback(ctx, shortId, action);
      } else if (prefix === "d") {
        await this.handleForceDoneCallback(ctx, shortId, action);
      } else {
        await ctx.answerCallbackQuery({ text: "Unknown action" });
      }
    });
  }

  private registerMessageHandler(): void {
    this.bot.on("message", async (ctx) => {
      const msg = ctx.message;
      const threadId = msg.message_thread_id;

      // General topic is strictly Control Plane
      if (!threadId || threadId <= 1) {
        if (msg.text && !msg.text.startsWith("/")) {
          await this.sendP0(
            undefined,
            "General topic is Control Plane only. Start a task with <code>/task &lt;repo&gt; &lt;slug&gt;</code>.",
          );
        }
        return;
      }

      const topic = this.store.getTopicByThread(threadId);
      if (!topic || topic.status !== "active") {
        await this.sendP0(
          threadId,
          "This topic is not linked to an active OpenCode session.",
        );
        return;
      }

      if (!msg.text) {
        await this.sendP0(
          threadId,
          "Only text messages are supported for prompts right now.",
        );
        return;
      }

      if (topic.activeFormShortId) {
        const handled = await this.forms.handleTextAnswer(
          topic.threadId,
          topic.activeFormShortId,
          msg.text,
        );
        if (handled) return;
      }

      let promptText = msg.text;
      const reply = msg.reply_to_message;
      if (
        reply &&
        !("forum_topic_created" in reply) &&
        reply.message_id !== threadId &&
        "text" in reply &&
        reply.text
      ) {
        promptText = `> ${reply.text.slice(0, 500)}\n\n${msg.text}`;
      }

      try {
        await this.client.session.prompt({
          sessionID: topic.sessionId,
          text: promptText,
          delivery: "queue",
        });
      } catch (err) {
        await this.sendError(threadId, "Prompt failed", err);
      }
    });
  }

  // --- EventHandlers called from EventSupervisor (MUST stay non-blocking) ---

  private threadForSession(sessionId: string): number | undefined {
    return this.store.getTopicBySession(sessionId)?.threadId;
  }

  onServerConnected(): void {
    void this.reconcileOnReconnect();
  }

  onTextDelta(sessionId: string, delta: string): void {
    const threadId = this.threadForSession(sessionId);
    if (threadId) this.streams.appendDelta(threadId, delta);
  }

  onTextEnded(sessionId: string, text: string): void {
    const threadId = this.threadForSession(sessionId);
    if (threadId) this.streams.setEndedText(threadId, text);
  }

  onToolStarted(sessionId: string, toolName: string): void {
    const threadId = this.threadForSession(sessionId);
    if (threadId) this.streams.recordToolStart(threadId, toolName);
  }

  onToolFinished(sessionId: string, _toolName: string, _ok: boolean): void {
    const threadId = this.threadForSession(sessionId);
    if (threadId) this.streams.recordToolFinish(threadId);
  }

  onSessionIdle(sessionId: string): void {
    const threadId = this.threadForSession(sessionId);
    if (threadId) void this.streams.finalize(threadId);
  }

  onSessionFailed(sessionId: string, message: string): void {
    const threadId = this.threadForSession(sessionId);
    if (!threadId) return;
    const hint = /auth|unauthorized|copilot|token|credential/i.test(message)
      ? "\nRun <code>/login copilot</code> to re-authenticate."
      : "";
    void this.streams.finalize(threadId, `❌ Error: ${message}${hint}`);
  }

  onSessionInterrupted(sessionId: string, reason: string): void {
    const threadId = this.threadForSession(sessionId);
    if (threadId) void this.streams.finalize(threadId, `🛑 Interrupted (${reason}).`);
  }

  onPermissionAsked(req: {
    id: string;
    sessionID: string;
    action: string;
    resources: readonly string[];
    save?: readonly string[];
    message?: string;
  }): void {
    void this.presentPermissionRequest(req);
  }

  onPermissionReplied(_sessionId: string, requestId: string): void {
    const row = this.store.getInteractionByOpencodeId(requestId);
    if (!row || row.status === "resolved") return;
    void this.settleLocalInteraction(row, "resolved", undefined, "Resolved.");
  }

  onFormCreated(form: {
    id: string;
    sessionID: string;
    title: string;
    fields: readonly Record<string, unknown>[];
  }): void {
    void this.forms.present(form);
  }

  onFormSettled(_sessionId: string, formId: string): void {
    const row = this.store.getInteractionByOpencodeId(formId);
    if (!row) return;
    void this.settleLocalInteraction(row, "resolved", undefined, "Form settled.");
  }

  onLocationShutdown(): void {
    for (const row of this.store.listPendingInteractions()) {
      if (row.kind === "permission" || row.kind === "form") {
        void this.settleLocalInteraction(
          row,
          "expired",
          "reload",
          "Cancelled (server reload).",
        );
      }
    }
  }

  async sweepExpiredInteractions(): Promise<void> {
    const expired = this.store.claimExpiredInteractions(Date.now());
    for (const row of expired) {
      try {
        if (row.kind === "permission") {
          await this.client.permission
            .reply({
              sessionID: row.sessionId,
              requestID: row.opencodeId,
              decision: "reject",
              message: "Timed out waiting for Telegram approval.",
            })
            .catch((err) => {
              if (!isAlreadySettledError(err)) throw err;
            });
          await this.expireSiblings(
            row.sessionId,
            row.shortId,
            "Cancelled (sibling rejected).",
          );
        } else if (row.kind === "form") {
          this.store.setActiveForm(row.threadId, null);
          await this.client.session.form
            .cancel({
              sessionID: row.sessionId,
              formID: row.opencodeId,
              message: "Timed out waiting for Telegram response.",
            })
            .catch((err) => {
              if (!isAlreadySettledError(err)) throw err;
            });
        }
      } catch (err) {
        console.warn(
          "[ttl] failed settling expired interaction:",
          formatError(err),
        );
      } finally {
        await this.settleLocalInteraction(
          row,
          "expired",
          "timeout",
          "⏱️ Timed out (auto-rejected).",
        );
      }
    }
  }

  /**
   * Rebuilds bot.db topic mappings from OpenCode session metadata if bot.db is empty,
   * and refreshes worktree inventory on startup.
   */
  async bootstrapOnStartup(): Promise<void> {
    try {
      if (this.store.listActiveTopics().length === 0) {
        const list = await this.client.session.list({
          archived: false,
          limit: 50,
        });
        for (const s of list.data) {
          const meta = s.metadata as Record<string, unknown> | undefined;
          const topicId = Number(meta?.telegramTopicId);
          const chatId = Number(meta?.telegramChatId);
          if (
            Number.isInteger(topicId) &&
            topicId > 1 &&
            chatId === this.config.allowedChatId
          ) {
            this.store.upsertTopic({
              threadId: topicId,
              sessionId: s.id,
              projectId: String(meta?.projectID ?? s.projectID),
              repo: String(meta?.repo ?? "unknown"),
              taskSlug: String(meta?.taskSlug ?? s.id.slice(0, 8)),
              worktreeDir: String(meta?.worktreeDir ?? s.location.directory),
            });
          }
        }
      }

      const projects = new Set(
        this.store.listActiveTopics().map((t) => t.projectId),
      );
      for (const projectID of projects) {
        await this.client.worktree
          .refresh({ projectID })
          .catch((err) =>
            console.warn("[boot] worktree refresh failed:", formatError(err)),
          );
      }
    } catch (err) {
      console.warn("[boot] startup recovery skipped:", formatError(err));
    }
  }

  // --- Internal helpers ---

  private async reconcileOnReconnect(): Promise<void> {
    try {
      const topics = this.store.listActiveTopics();
      const activeSessions = await this.client.session.active();
      const seenPermissionIds = new Set<string>();
      const seenFormIds = new Set<string>();

      for (const topic of topics) {
        if (
          this.streams.hasActiveStream(topic.threadId) &&
          !activeSessions[topic.sessionId]
        ) {
          await this.streams.finalize(
            topic.threadId,
            "Server reconnected; previous turn ended.",
          );
        }

        const perms = await this.client.permission
          .list({ sessionID: topic.sessionId })
          .catch(() => []);
        for (const p of perms) {
          seenPermissionIds.add(p.id);
          await this.presentPermissionRequest(p);
        }

        const forms = await this.client.session.form
          .list({ sessionID: topic.sessionId })
          .catch(() => []);
        for (const f of forms) {
          seenFormIds.add(f.id);
          await this.forms.present({
            id: f.id,
            sessionID: f.sessionID,
            title: f.title,
            fields: f.fields as unknown as Record<string, unknown>[],
          });
        }
      }

      for (const row of this.store.listPendingInteractions()) {
        if (
          (row.kind === "permission" && !seenPermissionIds.has(row.opencodeId)) ||
          (row.kind === "form" && !seenFormIds.has(row.opencodeId))
        ) {
          await this.settleLocalInteraction(
            row,
            "expired",
            "gone",
            "No longer pending on server.",
          );
        }
      }
    } catch (err) {
      console.warn("[sse] reconnect reconciliation failed:", formatError(err));
    }
  }

  private async presentPermissionRequest(req: {
    id: string;
    sessionID: string;
    action: string;
    resources: readonly string[];
    save?: readonly string[];
    message?: string;
  }): Promise<void> {
    const topic = this.store.getTopicBySession(req.sessionID);
    if (!topic) return;

    const row = this.store.insertInteractionIfNew({
      kind: "permission",
      opencodeId: req.id,
      sessionId: req.sessionID,
      threadId: topic.threadId,
      chatId: this.config.allowedChatId,
      payload: {},
      expiresAt: Date.now() + this.config.permissionTtlMs,
    });
    if (!row) return;

    const hideAlways = isSensitivePermission(req.action);
    const kb = new InlineKeyboard().text("✅ Allow Once", `p:${row.shortId}:o`);
    if (!hideAlways) kb.text("🔓 Allow Always", `p:${row.shortId}:a`);
    kb.text("❌ Reject", `p:${row.shortId}:r`);

    const html = [
      `🔐 <b>Permission requested:</b> <code>${escapeHtml(req.action)}</code>`,
      req.resources
        .map((r) => `<code>${escapeHtml(redactSecrets(r))}</code>`)
        .join("\n"),
      !hideAlways && req.save?.length
        ? `\n<i>Always saves:</i> <code>${escapeHtml(req.save.join(", "))}</code>`
        : "",
      req.message ? `\n${escapeHtml(redactSecrets(req.message))}` : "",
    ]
      .filter(Boolean)
      .join("\n");

    const msgId = await this.sendP0(topic.threadId, html, kb);
    this.store.setInteractionMessageId(row.shortId, msgId);
  }

  private async handlePermissionCallback(
    ctx: Context,
    shortId: string,
    action: string,
  ): Promise<void> {
    const decision =
      action === "o"
        ? "once"
        : action === "a"
          ? "always"
          : action === "r"
            ? "reject"
            : undefined;
    if (!decision) {
      await ctx.answerCallbackQuery({ text: "Invalid decision" });
      return;
    }

    const claimed = this.store.claimInteraction(shortId, decision);
    if (!claimed) {
      await ctx.answerCallbackQuery({ text: "Already handled" });
      return;
    }
    await ctx.answerCallbackQuery({ text: `Applying: ${decision}…` });

    try {
      await this.client.permission.reply({
        sessionID: claimed.sessionId,
        requestID: claimed.opencodeId,
        decision,
      });
      await this.settleLocalInteraction(
        claimed,
        "resolved",
        decision,
        `Decision: ${decision}`,
      );
      if (decision === "reject") {
        await this.expireSiblings(
          claimed.sessionId,
          shortId,
          "Rejected (sibling rejection).",
        );
      }
    } catch (err) {
      if (isAlreadySettledError(err)) {
        await this.settleLocalInteraction(
          claimed,
          "resolved",
          "already_settled",
          "Already settled on server.",
        );
        return;
      }
      this.store.revertClaimToPending(shortId);
      await this.sendError(claimed.threadId, "Permission reply failed", err);
    }
  }

  private async handleForceDoneCallback(
    ctx: Context,
    shortId: string,
    action: string,
  ): Promise<void> {
    const claimed = this.store.claimInteraction(shortId, action);
    if (!claimed) {
      await ctx.answerCallbackQuery({ text: "Already handled" });
      return;
    }
    const payload = JSON.parse(claimed.payloadJson) as ForceDonePayload;
    if (action !== "y") {
      await ctx.answerCallbackQuery({ text: "Cancelled" });
      this.store.setTopicStatus(claimed.threadId, "active");
      await this.settleLocalInteraction(
        claimed,
        "resolved",
        "cancel",
        "Worktree kept active.",
      );
      return;
    }

    await ctx.answerCallbackQuery({ text: "Force deleting worktree…" });
    try {
      await this.client.worktree.remove({
        projectID: payload.projectId,
        directory: payload.directory,
        force: true,
      });
      await this.settleLocalInteraction(
        claimed,
        "resolved",
        "force_delete",
        "🗑️ Worktree force-deleted.",
      );
      await this.finishClosingTopic(claimed.threadId);
    } catch (err) {
      this.store.setTopicStatus(claimed.threadId, "active");
      this.store.markInteractionStatus(shortId, "resolved", "failed");
      await this.sendError(claimed.threadId, "Force delete failed", err);
    }
  }

  private async settleLocalInteraction(
    row: PendingInteraction,
    status: "resolved" | "expired",
    action: string | undefined,
    note: string,
  ): Promise<void> {
    this.store.markInteractionStatus(row.shortId, status, action);
    if (row.kind === "form") {
      this.store.setActiveForm(row.threadId, null);
    }
    await this.clearButtons(row, note);
  }

  private async expireSiblings(
    sessionId: string,
    excludeShortId: string,
    note: string,
  ): Promise<void> {
    for (const sib of this.store.expireSiblingPermissions(
      sessionId,
      excludeShortId,
    )) {
      await this.clearButtons(sib, note);
    }
  }

  private async finishClosingTopic(threadId: number): Promise<void> {
    this.store.deleteTopic(threadId);
    await this.sendP0(threadId, "✅ Session archived and worktree removed.");
    await this.limiter
      .enqueueP0(() =>
        this.bot.api.closeForumTopic(this.config.allowedChatId, threadId),
      )
      .catch(() => undefined);
  }

  private async pollCopilotOAuth(
    integrationId: string,
    attemptId: string,
    expiresAt: number,
    threadId: number | undefined,
    codeMessageId: number,
  ): Promise<void> {
    const deadline = Number.isFinite(expiresAt)
      ? Math.min(expiresAt, Date.now() + 15 * 60_000)
      : Date.now() + 10 * 60_000;

    try {
      while (Date.now() < deadline) {
        await Bun.sleep(3000);
        const res = await this.client.integration.oauth.status({
          integrationID: integrationId,
          attemptID: attemptId,
        });
        const status = res.data.status;
        if (status === "pending") continue;

        await this.deleteMessageQuietly(codeMessageId);
        if (status === "complete") {
          await this.sendP0(threadId, "✅ GitHub Copilot authenticated.");
        } else if (status === "failed") {
          await this.sendP0(
            threadId,
            `❌ Copilot login failed: <code>${escapeHtml(redactSecrets(res.data.message))}</code>`,
          );
        } else {
          await this.sendP0(threadId, "⏱️ Copilot login attempt expired.");
        }
        return;
      }

      await this.client.integration.oauth
        .cancel({ integrationID: integrationId, attemptID: attemptId })
        .catch(() => undefined);
      await this.deleteMessageQuietly(codeMessageId);
      await this.sendP0(threadId, "⏱️ Copilot login timed out.");
    } catch (err) {
      await this.deleteMessageQuietly(codeMessageId);
      if (!isAlreadySettledError(err)) {
        await this.sendError(threadId, "Copilot login polling error", err);
      }
    }
  }

  private async clearButtons(
    row: PendingInteraction,
    note: string,
  ): Promise<void> {
    if (!row.messageId) return;
    await this.limiter
      .enqueueP0(() =>
        this.bot.api.editMessageText(
          row.chatId,
          row.messageId!,
          `<i>${escapeHtml(note)}</i>`,
          { parse_mode: "HTML" },
        ),
      )
      .catch(() => undefined);
  }

  private async deleteMessageQuietly(messageId: number): Promise<void> {
    await this.limiter
      .enqueueP0(() =>
        this.bot.api.deleteMessage(this.config.allowedChatId, messageId),
      )
      .catch(() => undefined);
  }

  private async sendError(
    threadId: number | undefined,
    label: string,
    err: unknown,
  ): Promise<void> {
    await this.sendP0(
      threadId,
      `❌ ${escapeHtml(label)}: <code>${escapeHtml(redactSecrets(formatError(err)))}</code>`,
    );
  }

  private async sendP0(
    threadId: number | undefined,
    html: string,
    replyMarkup?: InlineKeyboard,
  ): Promise<number> {
    return this.limiter.enqueueP0(() =>
      this.sendHtmlDirect(threadId, html, replyMarkup),
    );
  }

  private async editP0(
    messageId: number,
    html: string,
    replyMarkup?: InlineKeyboard,
  ): Promise<void> {
    await this.limiter.enqueueP0(() =>
      this.editHtmlDirect(messageId, html, replyMarkup),
    );
  }

  private async sendHtmlDirect(
    threadId: number | undefined,
    html: string,
    replyMarkup?: InlineKeyboard,
  ): Promise<number> {
    const opts = {
      ...threadOpt(threadId),
      ...(replyMarkup ? { reply_markup: replyMarkup } : {}),
    };
    try {
      return (
        await this.bot.api.sendMessage(this.config.allowedChatId, html, {
          ...opts,
          parse_mode: "HTML",
        })
      ).message_id;
    } catch (err) {
      if (isTelegramParseEntityError(err)) {
        return (
          await this.bot.api.sendMessage(
            this.config.allowedChatId,
            stripHtmlToPlain(html).slice(0, 4000),
            opts,
          )
        ).message_id;
      }
      throw err;
    }
  }

  private async editHtmlDirect(
    messageId: number,
    html: string,
    replyMarkup?: InlineKeyboard,
  ): Promise<void> {
    const opts = replyMarkup ? { reply_markup: replyMarkup } : {};
    try {
      await this.bot.api.editMessageText(
        this.config.allowedChatId,
        messageId,
        html,
        { ...opts, parse_mode: "HTML" },
      );
    } catch (err) {
      if (isTelegramParseEntityError(err)) {
        await this.bot.api.editMessageText(
          this.config.allowedChatId,
          messageId,
          stripHtmlToPlain(html).slice(0, 4000),
          opts,
        );
        return;
      }
      throw err;
    }
  }
}
