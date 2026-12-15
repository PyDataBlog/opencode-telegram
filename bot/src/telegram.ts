import type { OpenCodeClient } from "@opencode/client";
import { Bot, InlineKeyboard, InputFile, type Context } from "grammy";
import type { BotConfig } from "./config.ts";
import {
  chunkTelegramHtml,
  escapeHtml,
  markdownToTelegramHtml,
  stripHtmlToPlain,
} from "./format.ts";
import type { RepoJobQueue } from "./jobs.ts";
import {
  formatError,
  isAlreadySettledError,
  isWorktreeForceRequired,
} from "./opencode.ts";
import type { SupergroupRateLimiter } from "./rate-limiter.ts";
import type { BotStore, PendingInteraction } from "./store.ts";
import { isTelegramParseEntityError, TopicStreamManager } from "./stream.ts";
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

interface FormPayload {
  readonly formId: string;
  readonly sessionId: string;
  readonly title: string;
  readonly fields: readonly Record<string, unknown>[];
  fieldIndex: number;
  answers: Record<string, string | number | boolean | string[]>;
  selectedMulti: string[];
}

interface ForceDonePayload {
  readonly projectId: string;
  readonly directory: string;
  readonly threadId: number;
  readonly sessionId: string;
}

function isSensitivePermission(action: string): boolean {
  return (
    action === "shell" ||
    action.startsWith("github_") ||
    action === "external_directory"
  );
}

/**
 * Omit message_thread_id for General topic (undefined / 1); Telegram rejects thread_id: 1.
 */
function threadOpt(threadId: number | undefined): {
  message_thread_id?: number;
} {
  return threadId && threadId > 1 ? { message_thread_id: threadId } : {};
}

export class TelegramController {
  readonly bot: Bot;
  readonly streams: TopicStreamManager;
  private readonly config: BotConfig;
  private readonly client: OpenCodeClient;
  private readonly store: BotStore;
  private readonly limiter: SupergroupRateLimiter;
  private readonly jobs: RepoJobQueue;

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
      editHtml: (threadId, messageId, html) =>
        this.editHtmlDirect(threadId, messageId, html),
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
        if (this.config.logLevel === "debug") {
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
    this.bot.command("help", async (ctx) => {
      const help = [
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
      ].join("\n");
      await this.sendP0(ctx.message?.message_thread_id, help);
    });

    this.bot.command("status", async (ctx) => {
      const threadId = ctx.message?.message_thread_id;
      if (threadId && threadId > 1) {
        const topic = this.store.getTopicByThread(threadId);
        if (!topic) {
          await this.sendP0(threadId, "No OpenCode session bound to this topic.");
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
      const lines = [
        `<b>Active tasks:</b> ${topics.length}`,
        `<b>Pending interactions:</b> ${pending.length}`,
        ...topics.map(
          (t) =>
            `• <code>${escapeHtml(t.repo)}/${escapeHtml(t.taskSlug)}</code> (topic ${t.threadId})`,
        ),
      ];
      await this.sendP0(undefined, lines.join("\n"));
    });

    this.bot.command("repos", async (ctx) => {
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

        const body =
          repos.length > 0
            ? `<b>Cloned repositories:</b>\n${repos.join("\n")}`
            : "No repositories cloned yet. Use <code>/clone owner/repo</code>.";
        await this.sendP0(threadId, body);
      } catch (err) {
        await this.sendP0(
          threadId,
          `Failed to list repos: <code>${escapeHtml(formatError(err))}</code>`,
        );
      }
    });

    this.bot.command("clone", async (ctx) => {
      const threadId = ctx.message?.message_thread_id;
      if (threadId && threadId > 1) {
        await this.sendP0(
          threadId,
          "Run <code>/clone &lt;owner/repo&gt;</code> in the General topic.",
        );
        return;
      }
      const arg = (ctx.match ?? "").trim();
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
          const cmd = buildHardenedCloneCommand(target);
          const created = await this.client.shell.create({
            location: { directory: this.config.workspacesRoot },
            command: cmd,
          });
          const shellId = created.data.id;
          // Poll shell until exited (max 5 minutes)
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
          // Register canonical checkout with OpenCode
          const loc = await this.client.location.get({
            location: { directory: target.targetDir },
          });
          await this.sendP0(
            undefined,
            `✅ Cloned <code>${escapeHtml(target.repo)}</code> (project <code>${escapeHtml(loc.project.id.slice(0, 10))}</code>).\nStart a task: <code>/task ${escapeHtml(target.repo)} my-task</code>`,
          );
        } catch (err) {
          await this.sendP0(
            undefined,
            `❌ Clone error: <code>${escapeHtml(redactSecrets(formatError(err)))}</code>`,
          );
        }
      });
    });

    this.bot.command("task", async (ctx) => {
      const threadId = ctx.message?.message_thread_id;
      if (threadId && threadId > 1) {
        await this.sendP0(
          threadId,
          "Create new tasks from the General topic: <code>/task &lt;repo&gt; &lt;slug&gt; [branch]</code>.",
        );
        return;
      }

      const args = (ctx.match ?? "").trim().split(/\s+/).filter(Boolean);
      const rawRepo = args[0];
      const rawSlug = args[1];
      const rawBranch = args[2];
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
          const canonicalDir = `${this.config.workspacesRoot}/${repo}`;
          const loc = await this.client.location.get({
            location: { directory: canonicalDir },
          });
          const projectId = loc.project.id;

          const wt = await this.client.worktree.create(
            {
              projectID: projectId,
              directory: parentDir,
              name: slug,
              branch,
            },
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
          await this.sendP0(
            undefined,
            `❌ Failed to create task: <code>${escapeHtml(redactSecrets(formatError(err)))}</code>`,
          );
        }
      });
    });

    this.bot.command("login", async (ctx) => {
      const threadId = ctx.message?.message_thread_id;
      const target = (ctx.match ?? "").trim().toLowerCase();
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

        const attemptRes = await this.client.integration.oauth.connect({
          integrationID: integrationId,
          methodID: oauthMethod.id,
        });
        const attempt = attemptRes.data;
        const code = extractDeviceCode(attempt.instructions);
        const kb = new InlineKeyboard().url("Open GitHub Login", attempt.url);

        const textLines = [
          "<b>GitHub Copilot Device Login</b>",
          code ? `Code: <code>${escapeHtml(code)}</code>` : "",
          escapeHtml(attempt.instructions),
        ].filter(Boolean);

        const msgId = await this.limiter.enqueueP0(async () => {
          const sent = await this.bot.api.sendMessage(
            this.config.allowedChatId,
            textLines.join("\n\n"),
            {
              ...threadOpt(threadId),
              parse_mode: "HTML",
              reply_markup: kb,
            },
          );
          return sent.message_id;
        });

        // Poll OAuth attempt status in background; auto-delete device-code prompt on settle
        void this.pollCopilotOAuth(
          integrationId,
          attempt.attemptID,
          attempt.time.expires,
          threadId,
          msgId,
        );
      } catch (err) {
        await this.sendP0(
          threadId,
          `❌ Copilot login failed: <code>${escapeHtml(formatError(err))}</code>`,
        );
      }
    });

    this.bot.command("stop", async (ctx) => {
      const topic = await this.requireTaskTopic(ctx);
      if (!topic) return;
      try {
        const res = await this.client.session.interrupt({
          sessionID: topic.sessionId,
          resume: false,
        });
        await this.sendP0(
          topic.threadId,
          res.interrupted ? "🛑 Turn interrupted." : "Session was already idle.",
        );
      } catch (err) {
        await this.sendP0(
          topic.threadId,
          `❌ Interrupt failed: <code>${escapeHtml(formatError(err))}</code>`,
        );
      }
    });

    this.bot.command("agent", async (ctx) => {
      const topic = await this.requireTaskTopic(ctx);
      if (!topic) return;
      const agent = (ctx.match ?? "").trim();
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
    });

    this.bot.command("model", async (ctx) => {
      const topic = await this.requireTaskTopic(ctx);
      if (!topic) return;
      const raw = (ctx.match ?? "").trim();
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
        model: {
          providerID: raw.slice(0, slash),
          id: raw.slice(slash + 1),
        },
      });
      await this.sendP0(
        topic.threadId,
        `Switched model to <code>${escapeHtml(raw)}</code>.`,
      );
    });

    this.bot.command("diff", async (ctx) => {
      const topic = await this.requireTaskTopic(ctx);
      if (!topic) return;
      try {
        const vcsDiff = await this.client.vcs.diff({
          location: { directory: topic.worktreeDir },
          mode: "working",
          context: 3,
        });
        const files = vcsDiff.data;
        if (files.length === 0) {
          await this.sendP0(topic.threadId, "Working tree is clean.");
          return;
        }
        const combined = redactSecrets(
          files.map((f) => `# ${f.file} (+${f.additions}/-${f.deletions})\n${f.patch}`).join("\n\n"),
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
        } else {
          const html = `<blockquote expandable><pre><code class="language-diff">${escapeHtml(combined)}</code></pre></blockquote>`;
          for (const chunk of chunkTelegramHtml(html)) {
            await this.sendP0(topic.threadId, chunk);
          }
        }
      } catch (err) {
        await this.sendP0(
          topic.threadId,
          `❌ Diff failed: <code>${escapeHtml(formatError(err))}</code>`,
        );
      }
    });

    this.bot.command("compact", async (ctx) => {
      const topic = await this.requireTaskTopic(ctx);
      if (!topic) return;
      await this.client.session.compact({ sessionID: topic.sessionId });
      await this.sendP0(topic.threadId, "🗜️ Compaction requested.");
    });

    this.bot.command("undo", async (ctx) => {
      const topic = await this.requireTaskTopic(ctx);
      if (!topic) return;
      try {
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
        await this.client.session.revert.commit({
          sessionID: topic.sessionId,
        });
        await this.sendP0(topic.threadId, "↩️ Reverted last turn and files.");
      } catch (err) {
        await this.sendP0(
          topic.threadId,
          `❌ Undo failed: <code>${escapeHtml(formatError(err))}</code>`,
        );
      }
    });

    this.bot.command("done", async (ctx) => {
      const topic = await this.requireTaskTopic(ctx);
      if (!topic) return;

      await this.sendP0(topic.threadId, "⏳ Wrapping up session &amp; worktree…");
      this.store.setTopicStatus(topic.threadId, "closing");

      this.jobs.enqueue(topic.repo, async () => {
        try {
          // 1. Interrupt active turn if running
          const active = await this.client.session.active();
          if (active[topic.sessionId]) {
            await this.client.session.interrupt({
              sessionID: topic.sessionId,
              resume: false,
            });
          }
          // 2. Archive session before removing worktree
          await this.client.session
            .update({ sessionID: topic.sessionId, archived: true })
            .catch(() => undefined);

          // 3. Attempt safe worktree removal (force: false)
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
                threadId: topic.threadId,
                sessionId: topic.sessionId,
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
                const sent = await this.limiter.enqueueP0(() =>
                  this.bot.api.sendMessage(
                    this.config.allowedChatId,
                    `⚠️ Worktree <code>${escapeHtml(topic.worktreeDir)}</code> has uncommitted changes. Discard and delete?`,
                    {
                      ...threadOpt(topic.threadId),
                      parse_mode: "HTML",
                      reply_markup: kb,
                    },
                  ),
                );
                this.store.setInteractionMessageId(
                  interaction.shortId,
                  sent.message_id,
                );
              }
              return;
            }
            throw err;
          }

          await this.finishClosingTopic(topic.threadId);
        } catch (err) {
          this.store.setTopicStatus(topic.threadId, "active");
          await this.sendP0(
            topic.threadId,
            `❌ Cleanup failed: <code>${escapeHtml(formatError(err))}</code>`,
          );
        }
      });
    });
  }

  private registerCallbacks(): void {
    this.bot.on("callback_query:data", async (ctx) => {
      const data = ctx.callbackQuery.data;
      const parts = data.split(":");
      const prefix = parts[0];
      const shortId = parts[1];
      const action = parts[2];

      if (!prefix || !shortId || !action) {
        await ctx.answerCallbackQuery({ text: "Invalid action" });
        return;
      }

      if (prefix === "p") {
        await this.handlePermissionCallback(ctx, shortId, action);
        return;
      }
      if (prefix === "f") {
        await this.handleFormCallback(ctx, shortId, action);
        return;
      }
      if (prefix === "d") {
        await this.handleForceDoneCallback(ctx, shortId, action);
        return;
      }

      await ctx.answerCallbackQuery({ text: "Unknown action" });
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

      // If this topic is currently awaiting a free-text form answer, route it there instead of prompting
      if (topic.activeFormShortId) {
        const handled = await this.handleFormTextAnswer(
          topic.threadId,
          topic.activeFormShortId,
          msg.text,
        );
        if (handled) return;
      }

      // Extract non-root quoted reply context if the user replied to a specific message inside the topic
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
        await this.sendP0(
          threadId,
          `❌ Prompt failed: <code>${escapeHtml(redactSecrets(formatError(err)))}</code>`,
        );
      }
    });
  }

  // --- Event handlers called from EventSupervisor (MUST stay non-blocking) ---

  onServerConnected(): void {
    void this.reconcileOnReconnect();
  }

  onTextDelta(sessionId: string, delta: string): void {
    const topic = this.store.getTopicBySession(sessionId);
    if (!topic) return;
    this.streams.appendDelta(topic.threadId, delta);
  }

  onTextEnded(sessionId: string, text: string): void {
    const topic = this.store.getTopicBySession(sessionId);
    if (!topic) return;
    this.streams.setEndedText(topic.threadId, text);
  }

  onToolStarted(sessionId: string, toolName: string): void {
    const topic = this.store.getTopicBySession(sessionId);
    if (!topic) return;
    this.streams.recordToolStart(topic.threadId, toolName);
  }

  onToolFinished(sessionId: string, toolName: string, ok: boolean): void {
    const topic = this.store.getTopicBySession(sessionId);
    if (!topic) return;
    this.streams.recordToolFinish(topic.threadId, toolName, ok);
  }

  onSessionIdle(sessionId: string): void {
    const topic = this.store.getTopicBySession(sessionId);
    if (!topic) return;
    void this.streams.finalize(topic.threadId);
  }

  onSessionFailed(sessionId: string, message: string): void {
    const topic = this.store.getTopicBySession(sessionId);
    if (!topic) return;
    const hint = /auth|unauthorized|copilot|token|credential/i.test(message)
      ? "\nRun <code>/login copilot</code> to re-authenticate."
      : "";
    void this.streams.finalize(topic.threadId, `❌ Error: ${message}${hint}`);
  }

  onSessionInterrupted(sessionId: string, reason: string): void {
    const topic = this.store.getTopicBySession(sessionId);
    if (!topic) return;
    void this.streams.finalize(topic.threadId, `🛑 Interrupted (${reason}).`);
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
    this.store.markInteractionStatus(row.shortId, "resolved");
    if (row.messageId) {
      void this.clearButtons(row, "Resolved.");
    }
  }

  onFormCreated(form: {
    id: string;
    sessionID: string;
    title: string;
    fields: readonly Record<string, unknown>[];
  }): void {
    void this.presentForm(form);
  }

  onFormSettled(_sessionId: string, formId: string): void {
    const row = this.store.getInteractionByOpencodeId(formId);
    if (!row) return;
    this.store.markInteractionStatus(row.shortId, "resolved");
    this.store.setActiveForm(row.threadId, null);
    if (row.messageId) {
      void this.clearButtons(row, "Form settled.");
    }
  }

  onLocationShutdown(): void {
    // OpenCode cancels pending permissions and forms on location reload/shutdown
    for (const row of this.store.listPendingInteractions()) {
      if (row.kind === "permission" || row.kind === "form") {
        this.store.markInteractionStatus(row.shortId, "expired", "reload");
        if (row.kind === "form") {
          this.store.setActiveForm(row.threadId, null);
        }
        if (row.messageId) {
          void this.clearButtons(row, "Cancelled (server reload).");
        }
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
          const siblings = this.store.expireSiblingPermissions(
            row.sessionId,
            row.shortId,
          );
          for (const sib of siblings) {
            if (sib.messageId) {
              await this.clearButtons(sib, "Cancelled (sibling rejected).");
            }
          }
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
        console.warn("[ttl] failed settling expired interaction:", formatError(err));
      } finally {
        this.store.markInteractionStatus(row.shortId, "expired", "timeout");
        if (row.messageId) {
          await this.clearButtons(row, "⏱️ Timed out (auto-rejected).");
        }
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
        // Reconcile active streaming topics that became idle across server restart
        if (
          this.streams.hasActiveStream(topic.threadId) &&
          !activeSessions[topic.sessionId]
        ) {
          await this.streams.finalize(
            topic.threadId,
            "Server reconnected; previous turn ended.",
          );
        }

        // Session-scoped permission & form queries catch worktree sessions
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
          await this.presentForm({
            id: f.id,
            sessionID: f.sessionID,
            title: f.title,
            fields: f.fields as unknown as Record<string, unknown>[],
          });
        }
      }

      // Clean up locally pending items that disappeared on server during downtime
      for (const row of this.store.listPendingInteractions()) {
        if (row.kind === "permission" && !seenPermissionIds.has(row.opencodeId)) {
          this.store.markInteractionStatus(row.shortId, "expired", "gone");
          if (row.messageId) {
            await this.clearButtons(row, "No longer pending on server.");
          }
        } else if (row.kind === "form" && !seenFormIds.has(row.opencodeId)) {
          this.store.markInteractionStatus(row.shortId, "expired", "gone");
          this.store.setActiveForm(row.threadId, null);
          if (row.messageId) {
            await this.clearButtons(row, "No longer pending on server.");
          }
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
      payload: req,
      expiresAt: Date.now() + this.config.permissionTtlMs,
    });
    if (!row) return;

    const hideAlways = isSensitivePermission(req.action);
    const kb = new InlineKeyboard().text("✅ Allow Once", `p:${row.shortId}:o`);
    if (!hideAlways) {
      kb.text("🔓 Allow Always", `p:${row.shortId}:a`);
    }
    kb.text("❌ Reject", `p:${row.shortId}:r`);

    const resourcesText = req.resources
      .map((r) => `<code>${escapeHtml(redactSecrets(r))}</code>`)
      .join("\n");
    const saveNote =
      !hideAlways && req.save?.length
        ? `\n<i>Always saves:</i> <code>${escapeHtml(req.save.join(", "))}</code>`
        : "";
    const msgNote = req.message
      ? `\n${escapeHtml(redactSecrets(req.message))}`
      : "";

    const html = [
      `🔐 <b>Permission requested:</b> <code>${escapeHtml(req.action)}</code>`,
      resourcesText,
      saveNote,
      msgNote,
    ]
      .filter(Boolean)
      .join("\n");

    const sent = await this.limiter.enqueueP0(() =>
      this.bot.api.sendMessage(this.config.allowedChatId, html, {
        ...threadOpt(topic.threadId),
        parse_mode: "HTML",
        reply_markup: kb,
      }),
    );
    this.store.setInteractionMessageId(row.shortId, sent.message_id);
  }

  private async handlePermissionCallback(
    ctx: Context,
    shortId: string,
    action: string,
  ): Promise<void> {
    const decision =
      action === "o" ? "once" : action === "a" ? "always" : action === "r" ? "reject" : undefined;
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
      this.store.markInteractionStatus(shortId, "resolved", decision);
      await this.clearButtons(claimed, `Decision: ${decision}`);

      if (decision === "reject") {
        const siblings = this.store.expireSiblingPermissions(
          claimed.sessionId,
          shortId,
        );
        for (const sib of siblings) {
          if (sib.messageId) {
            await this.clearButtons(sib, "Rejected (sibling rejection).");
          }
        }
      }
    } catch (err) {
      if (isAlreadySettledError(err)) {
        this.store.markInteractionStatus(shortId, "resolved", "already_settled");
        await this.clearButtons(claimed, "Already settled on server.");
        return;
      }
      this.store.revertClaimToPending(shortId);
      await this.sendP0(
        claimed.threadId,
        `❌ Permission reply failed: <code>${escapeHtml(formatError(err))}</code>`,
      );
    }
  }

  private async presentForm(form: {
    id: string;
    sessionID: string;
    title: string;
    fields: readonly Record<string, unknown>[];
  }): Promise<void> {
    const topic = this.store.getTopicBySession(form.sessionID);
    if (!topic) return;

    const payload: FormPayload = {
      formId: form.id,
      sessionId: form.sessionID,
      title: form.title,
      fields: form.fields.filter((f) => f.hidden !== true),
      fieldIndex: 0,
      answers: {},
      selectedMulti: [],
    };

    const row = this.store.insertInteractionIfNew({
      kind: "form",
      opencodeId: form.id,
      sessionId: form.sessionID,
      threadId: topic.threadId,
      chatId: this.config.allowedChatId,
      payload,
      expiresAt: Date.now() + this.config.permissionTtlMs,
    });
    if (!row) return;

    this.store.setActiveForm(topic.threadId, row.shortId);
    await this.renderFormStep(row.shortId, topic.threadId, payload);
  }

  private async renderFormStep(
    shortId: string,
    threadId: number,
    payload: FormPayload,
    editMessageId?: number,
  ): Promise<void> {
    const field = payload.fields[payload.fieldIndex];
    if (!field) {
      await this.submitCompletedForm(shortId, threadId, payload);
      return;
    }

    const type = String(field.type ?? "string");
    const label = String(field.title ?? field.label ?? field.key ?? "Input");
    const description =
      typeof field.description === "string" ? `\n<i>${escapeHtml(field.description)}</i>` : "";
    const stepText = `(${payload.fieldIndex + 1}/${payload.fields.length})`;

    const kb = new InlineKeyboard();
    let promptHint = "";

    if (type === "boolean") {
      kb.text("Yes", `f:${shortId}:true`).text("No", `f:${shortId}:false`).row();
    } else if (type === "external" && typeof field.url === "string") {
      kb.url("Open Link", field.url).row();
      kb.text("Continue", `f:${shortId}:ext_ok`).row();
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
          `f:${shortId}:${idx}`,
        ).row();
      });
      if (type === "multiselect") {
        kb.text("✅ Submit Selection", `f:${shortId}:done`).row();
      }
      if (field.custom === true) {
        promptHint = "\n<i>Or reply with a custom text message.</i>";
      }
    } else {
      promptHint = `\n<i>Reply with a ${escapeHtml(type)} value in this topic.</i>`;
    }

    kb.text("❌ Cancel", `f:${shortId}:cancel`);

    const html = `📝 <b>${escapeHtml(payload.title)}</b> ${stepText}\n<b>${escapeHtml(label)}</b>${description}${promptHint}`;

    if (editMessageId) {
      await this.limiter.enqueueP0(() =>
        this.bot.api.editMessageText(
          this.config.allowedChatId,
          editMessageId,
          html,
          { parse_mode: "HTML", reply_markup: kb },
        ),
      );
    } else {
      const sent = await this.limiter.enqueueP0(() =>
        this.bot.api.sendMessage(this.config.allowedChatId, html, {
          ...threadOpt(threadId),
          parse_mode: "HTML",
          reply_markup: kb,
        }),
      );
      this.store.setInteractionMessageId(shortId, sent.message_id);
    }
  }

  private async handleFormCallback(
    ctx: Context,
    shortId: string,
    action: string,
  ): Promise<void> {
    const row = this.store.getInteractionByShortId(shortId);
    if (!row || row.status !== "pending") {
      await ctx.answerCallbackQuery({ text: "Form already settled" });
      return;
    }

    const payload = JSON.parse(row.payloadJson) as FormPayload;

    if (action === "cancel") {
      const claimed = this.store.claimInteraction(shortId, "cancel");
      if (!claimed) {
        await ctx.answerCallbackQuery({ text: "Already handled" });
        return;
      }
      await ctx.answerCallbackQuery({ text: "Cancelling…" });
      this.store.setActiveForm(row.threadId, null);
      await this.client.session.form
        .cancel({
          sessionID: row.sessionId,
          formID: payload.formId,
          message: "Cancelled via Telegram",
        })
        .catch((err) => {
          if (!isAlreadySettledError(err)) throw err;
        });
      this.store.markInteractionStatus(shortId, "resolved", "cancel");
      await this.clearButtons(row, "Form cancelled.");
      return;
    }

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
        const idx = Number(action);
        const options = (field.options as Array<Record<string, unknown>>) ?? [];
        const opt = options[idx];
        if (!opt) {
          await ctx.answerCallbackQuery({ text: "Invalid option" });
          return;
        }
        const val = String(opt.value ?? opt.label ?? idx);
        const existing = payload.selectedMulti.indexOf(val);
        if (existing === -1) {
          payload.selectedMulti.push(val);
        } else {
          payload.selectedMulti.splice(existing, 1);
        }
        await ctx.answerCallbackQuery({ text: "Toggled" });
      }
    } else if (type === "string" && Array.isArray(field.options)) {
      const idx = Number(action);
      const options = field.options as Array<Record<string, unknown>>;
      const opt = options[idx];
      if (!opt) {
        await ctx.answerCallbackQuery({ text: "Invalid option" });
        return;
      }
      payload.answers[key] = String(opt.value ?? opt.label ?? idx);
      payload.fieldIndex += 1;
      await ctx.answerCallbackQuery({ text: "Selected" });
    } else {
      await ctx.answerCallbackQuery({ text: "Reply with text in this topic" });
      return;
    }

    this.store.updateInteractionPayload(shortId, payload);
    await this.renderFormStep(
      shortId,
      row.threadId,
      payload,
      row.messageId ?? undefined,
    );
  }

  private async handleFormTextAnswer(
    threadId: number,
    shortId: string,
    text: string,
  ): Promise<boolean> {
    const row = this.store.getInteractionByShortId(shortId);
    if (!row || row.status !== "pending") {
      this.store.setActiveForm(threadId, null);
      return false;
    }
    const payload = JSON.parse(row.payloadJson) as FormPayload;
    const field = payload.fields[payload.fieldIndex];
    if (!field) {
      this.store.setActiveForm(threadId, null);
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
        await this.sendP0(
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
        await this.sendP0(threadId, "Reply yes/no or tap a button.");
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
    this.store.updateInteractionPayload(shortId, payload);
    await this.renderFormStep(
      shortId,
      threadId,
      payload,
      row.messageId ?? undefined,
    );
    return true;
  }

  private async submitCompletedForm(
    shortId: string,
    threadId: number,
    payload: FormPayload,
  ): Promise<void> {
    const claimed = this.store.claimInteraction(shortId, "submit");
    if (!claimed) return;
    this.store.setActiveForm(threadId, null);

    try {
      await this.client.session.form.reply({
        sessionID: payload.sessionId,
        formID: payload.formId,
        answer: payload.answers,
      });
      this.store.markInteractionStatus(shortId, "resolved", "submit");
      await this.clearButtons(claimed, "✅ Response submitted.");
    } catch (err) {
      if (isAlreadySettledError(err)) {
        this.store.markInteractionStatus(shortId, "resolved", "already_settled");
        await this.clearButtons(claimed, "Form already settled.");
        return;
      }
      this.store.revertClaimToPending(shortId);
      this.store.setActiveForm(threadId, shortId);
      await this.sendP0(
        threadId,
        `❌ Form submit failed: <code>${escapeHtml(formatError(err))}</code>`,
      );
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
      this.store.markInteractionStatus(shortId, "resolved", "cancel");
      this.store.setTopicStatus(payload.threadId, "active");
      await this.clearButtons(claimed, "Worktree kept active.");
      return;
    }

    await ctx.answerCallbackQuery({ text: "Force deleting worktree…" });
    try {
      await this.client.worktree.remove({
        projectID: payload.projectId,
        directory: payload.directory,
        force: true,
      });
      this.store.markInteractionStatus(shortId, "resolved", "force_delete");
      await this.clearButtons(claimed, "🗑️ Worktree force-deleted.");
      await this.finishClosingTopic(payload.threadId);
    } catch (err) {
      this.store.setTopicStatus(payload.threadId, "active");
      this.store.markInteractionStatus(shortId, "resolved", "failed");
      await this.sendP0(
        payload.threadId,
        `❌ Force delete failed: <code>${escapeHtml(formatError(err))}</code>`,
      );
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
            `❌ Copilot login failed: <code>${escapeHtml(res.data.message)}</code>`,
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
        await this.sendP0(
          threadId,
          `❌ Copilot login polling error: <code>${escapeHtml(formatError(err))}</code>`,
        );
      }
    }
  }

  private async requireTaskTopic(ctx: Context) {
    const threadId = ctx.message?.message_thread_id;
    if (!threadId || threadId <= 1) {
      await this.sendP0(undefined, "Run this command inside a task topic.");
      return undefined;
    }
    const topic = this.store.getTopicByThread(threadId);
    if (!topic) {
      await this.sendP0(threadId, "No OpenCode session linked to this topic.");
      return undefined;
    }
    return topic;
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

  private async sendP0(
    threadId: number | undefined,
    html: string,
  ): Promise<number> {
    return this.limiter.enqueueP0(() => this.sendHtmlDirect(threadId, html));
  }

  private async sendHtmlDirect(
    threadId: number | undefined,
    html: string,
  ): Promise<number> {
    try {
      const sent = await this.bot.api.sendMessage(
        this.config.allowedChatId,
        html,
        {
          ...threadOpt(threadId),
          parse_mode: "HTML",
        },
      );
      return sent.message_id;
    } catch (err) {
      if (isTelegramParseEntityError(err)) {
        const sent = await this.bot.api.sendMessage(
          this.config.allowedChatId,
          stripHtmlToPlain(html).slice(0, 4000),
          threadOpt(threadId),
        );
        return sent.message_id;
      }
      throw err;
    }
  }

  private async editHtmlDirect(
    _threadId: number,
    messageId: number,
    html: string,
  ): Promise<void> {
    try {
      await this.bot.api.editMessageText(
        this.config.allowedChatId,
        messageId,
        html,
        { parse_mode: "HTML" },
      );
    } catch (err) {
      if (isTelegramParseEntityError(err)) {
        await this.bot.api.editMessageText(
          this.config.allowedChatId,
          messageId,
          stripHtmlToPlain(html).slice(0, 4000),
        );
        return;
      }
      throw err;
    }
  }
}

export { markdownToTelegramHtml };
