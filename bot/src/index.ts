import { loadConfig } from "./config.ts";
import { startHealthServer } from "./health.ts";
import { RepoJobQueue } from "./jobs.ts";
import { createOpenCodeClient, EventSupervisor } from "./opencode.ts";
import { SupergroupRateLimiter } from "./rate-limiter.ts";
import { BotStore } from "./store.ts";
import { TelegramController } from "./telegram.ts";

async function main(): Promise<void> {
  const config = loadConfig();
  const store = new BotStore(config.botDbPath);
  const limiter = new SupergroupRateLimiter({
    maxPerMinute: 16,
    burst: 5,
    p0Reserve: 2,
  });
  const jobs = new RepoJobQueue(2);
  const client = createOpenCodeClient(
    config.opencodeBaseUrl,
    config.opencodePassword,
  );

  const health = startHealthServer(config.healthPort, store);
  const controller = new TelegramController({
    config,
    client,
    store,
    limiter,
    jobs,
  });

  await controller.verifySetup();
  await controller.bootstrapOnStartup();

  const supervisor = new EventSupervisor(client, {
    onServerConnected: () => controller.onServerConnected(),
    onTextDelta: (sid, delta) => controller.onTextDelta(sid, delta),
    onTextEnded: (sid, text) => controller.onTextEnded(sid, text),
    onToolStarted: (sid, name) => controller.onToolStarted(sid, name),
    onToolFinished: (sid, name, ok) => controller.onToolFinished(sid, name, ok),
    onSessionIdle: (sid) => controller.onSessionIdle(sid),
    onSessionFailed: (sid, msg) => controller.onSessionFailed(sid, msg),
    onSessionInterrupted: (sid, reason) =>
      controller.onSessionInterrupted(sid, reason),
    onPermissionAsked: (req) => controller.onPermissionAsked(req),
    onPermissionReplied: (sid, rid) => controller.onPermissionReplied(sid, rid),
    onFormCreated: (form) => controller.onFormCreated(form),
    onFormSettled: (sid, fid) => controller.onFormSettled(sid, fid),
    onLocationShutdown: () => controller.onLocationShutdown(),
  });

  const ttlSweeper = setInterval(() => {
    void controller.sweepExpiredInteractions();
  }, 15_000);

  let shuttingDown = false;
  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.info(`[bot] received ${signal}; shutting down…`);
    clearInterval(ttlSweeper);
    supervisor.stop();
    controller.streams.closeAll();
    await controller.bot.stop().catch(() => undefined);
    limiter.close();
    health.stop();
    store.close();
    process.exit(0);
  };

  process.on("SIGTERM", () => void shutdown("SIGTERM"));
  process.on("SIGINT", () => void shutdown("SIGINT"));

  console.info(
    `[bot] starting Telegram long polling (chat=${config.allowedChatId}, health=:${config.healthPort})`,
  );
  void supervisor.run();
  await controller.bot.start({
    allowed_updates: ["message", "callback_query"],
  });
}

void main().catch((err) => {
  console.error("[bot] fatal startup error:", err);
  process.exit(1);
});
