import { loadConfig } from "./config.ts";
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

  // Pod-internal HTTP probe server decoupled from opencode-server availability
  const health = Bun.serve({
    hostname: "0.0.0.0",
    port: config.healthPort,
    fetch(req) {
      const { pathname } = new URL(req.url);
      if (pathname === "/healthz") return new Response("ok\n", { status: 200 });
      if (pathname === "/readyz") {
        try {
          return store.ping()
            ? new Response("ready\n", { status: 200 })
            : new Response("db-error\n", { status: 503 });
        } catch {
          return new Response("db-error\n", { status: 503 });
        }
      }
      return new Response("not found\n", { status: 404 });
    },
  });

  const controller = new TelegramController({
    config,
    client,
    store,
    limiter,
    jobs,
  });

  await controller.verifySetup();
  await controller.bootstrapOnStartup();

  const supervisor = new EventSupervisor(client, controller);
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
    health.stop(true);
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
