import type { BotStore } from "./store.ts";

export interface HealthServerHandle {
  stop(): void;
}

/**
 * Minimal pod-internal HTTP server for K8s httpGet probes on distroless (no curl/sh).
 * Intentionally decouples liveness/readiness from opencode-server availability so an
 * opencode-server Recreate rollout never causes CrashLoopBackOff on telegram-bot.
 */
export function startHealthServer(
  port: number,
  store: BotStore,
): HealthServerHandle {
  const server = Bun.serve({
    hostname: "0.0.0.0",
    port,
    fetch(req) {
      const url = new URL(req.url);
      if (url.pathname === "/healthz") {
        return new Response("ok\n", { status: 200 });
      }
      if (url.pathname === "/readyz") {
        try {
          const ok = store.ping();
          return new Response(ok ? "ready\n" : "db-error\n", {
            status: ok ? 200 : 503,
          });
        } catch {
          return new Response("db-error\n", { status: 503 });
        }
      }
      return new Response("not found\n", { status: 404 });
    },
  });

  return {
    stop() {
      server.stop(true);
    },
  };
}
