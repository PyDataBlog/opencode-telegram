import { OpenCode, type OpenCodeClient } from "@opencode/client";

export const SUBSCRIBED_EVENT_TYPES = [
  "session.text.delta",
  "session.text.ended",
  "session.tool.input.started",
  "session.tool.called",
  "session.tool.success",
  "session.tool.failed",
  "session.idle",
  "session.execution.failed",
  "session.execution.interrupted",
  "permission.asked",
  "permission.replied",
  "form.created",
  "form.replied",
  "form.cancelled",
  "location.shutdown",
] as const;

export type SubscribedEventType = (typeof SUBSCRIBED_EVENT_TYPES)[number];

export function createOpenCodeClient(
  baseUrl: string,
  password: string,
): OpenCodeClient {
  const token = Buffer.from(`opencode:${password}`, "utf8").toString("base64");
  return OpenCode.make({
    baseUrl,
    headers: {
      authorization: `Basic ${token}`,
    },
  });
}

function getErrorTag(err: unknown): string | undefined {
  if (!err || typeof err !== "object") return undefined;
  const rec = err as Record<string, unknown>;
  if (typeof rec._tag === "string") return rec._tag;
  if (typeof rec.name === "string") return rec.name;
  return undefined;
}

export function isWorktreeForceRequired(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const rec = err as Record<string, unknown>;
  const tag = getErrorTag(err);
  if (tag === "WorktreeError") {
    const data = rec.data as Record<string, unknown> | undefined;
    if (data?.forceRequired === true) return true;
    if (rec.forceRequired === true) return true;
  }
  const msg = err instanceof Error ? err.message : String(err);
  return /uncommitted|force/i.test(msg);
}

export function isAlreadySettledError(err: unknown): boolean {
  const tag = getErrorTag(err);
  if (
    tag === "PermissionNotFoundError" ||
    tag === "FormAlreadySettledError" ||
    tag === "FormNotFoundError" ||
    tag === "IntegrationAttemptNotFoundError"
  ) {
    return true;
  }
  if (err && typeof err === "object") {
    const status = (err as Record<string, unknown>).status;
    if (status === 404 || status === 409) return true;
  }
  return false;
}

export function formatError(err: unknown): string {
  if (!err) return "Unknown error";
  if (err instanceof Error) return err.message;
  if (typeof err === "object") {
    const rec = err as Record<string, unknown>;
    const data = rec.data as Record<string, unknown> | undefined;
    if (typeof data?.message === "string") return data.message;
    if (typeof rec.message === "string") return rec.message;
  }
  return String(err);
}

export interface EventHandlers {
  readonly onServerConnected: () => void;
  readonly onTextDelta: (sessionId: string, delta: string) => void;
  readonly onTextEnded: (sessionId: string, text: string) => void;
  readonly onToolStarted: (sessionId: string, toolName: string) => void;
  readonly onToolFinished: (
    sessionId: string,
    toolName: string,
    ok: boolean,
  ) => void;
  readonly onSessionIdle: (sessionId: string) => void;
  readonly onSessionFailed: (sessionId: string, message: string) => void;
  readonly onSessionInterrupted: (sessionId: string, reason: string) => void;
  readonly onPermissionAsked: (request: {
    id: string;
    sessionID: string;
    action: string;
    resources: readonly string[];
    save?: readonly string[];
    message?: string;
  }) => void;
  readonly onPermissionReplied: (sessionId: string, requestId: string) => void;
  readonly onFormCreated: (form: {
    id: string;
    sessionID: string;
    title: string;
    fields: readonly Record<string, unknown>[];
  }) => void;
  readonly onFormSettled: (sessionId: string, formId: string) => void;
  readonly onLocationShutdown: () => void;
}

/**
 * Reconnectable SSE supervisor for `@opencode/client` `event.subscribe()`.
 * - Never awaits slow Telegram I/O inside the iterator (prevents shared-stream overflow).
 * - Tracks `(sessionID, toolCallId) -> toolName` from `session.tool.input.started`.
 * - Runs a 30s `server.info()` watchdog to catch half-open TCP drops after K8s pod recycles.
 */
export class EventSupervisor {
  private readonly client: OpenCodeClient;
  private readonly handlers: EventHandlers;
  private readonly toolNames = new Map<string, string>();
  private stopRequested = false;
  private activeAbort: AbortController | undefined;
  private lastHealthyAt = 0;

  constructor(client: OpenCodeClient, handlers: EventHandlers) {
    this.client = client;
    this.handlers = handlers;
  }

  get serverHealthy(): boolean {
    return Date.now() - this.lastHealthyAt < 65_000;
  }

  async run(): Promise<void> {
    let backoffMs = 500;

    while (!this.stopRequested) {
      const controller = new AbortController();
      this.activeAbort = controller;
      const connectedAt = Date.now();

      const watchdog = setInterval(async () => {
        if (this.stopRequested || controller.signal.aborted) return;
        try {
          await this.client.server.info({
            signal: AbortSignal.timeout(5000),
          });
          this.lastHealthyAt = Date.now();
        } catch (err) {
          console.warn("[sse] liveness probe failed; forcing reconnect:", formatError(err));
          controller.abort();
        }
      }, 30_000);

      try {
        const stream = this.client.event.subscribe({
          types: [...SUBSCRIBED_EVENT_TYPES],
          signal: controller.signal,
        });

        for await (const event of stream) {
          if (this.stopRequested) break;
          this.lastHealthyAt = Date.now();
          this.dispatchSync(event as unknown as Record<string, unknown>);
          if (Date.now() - connectedAt > 10_000) {
            backoffMs = 500;
          }
        }
      } catch (err) {
        if (!this.stopRequested && !controller.signal.aborted) {
          console.warn("[sse] stream disconnected:", formatError(err));
        }
      } finally {
        clearInterval(watchdog);
        if (this.activeAbort === controller) {
          this.activeAbort = undefined;
        }
      }

      if (this.stopRequested) break;
      const jitter = Math.floor(Math.random() * 250);
      await Bun.sleep(backoffMs + jitter);
      backoffMs = Math.min(15_000, backoffMs * 2);
    }
  }

  stop(): void {
    this.stopRequested = true;
    this.activeAbort?.abort();
  }

  /**
   * Synchronous, non-blocking event router so the SSE consumer never stalls.
   */
  dispatchSync(event: Record<string, unknown>): void {
    const type = event.type;
    const data = event.data as Record<string, unknown> | undefined;
    if (typeof type !== "string") return;

    switch (type) {
      case "server.connected":
        this.handlers.onServerConnected();
        return;
      case "location.shutdown":
        this.handlers.onLocationShutdown();
        return;
      default:
        break;
    }

    if (!data) return;

    switch (type) {
      case "session.text.delta": {
        const sessionId = String(data.sessionID ?? "");
        const delta = String(data.delta ?? "");
        if (sessionId && delta) {
          this.handlers.onTextDelta(sessionId, delta);
        }
        break;
      }
      case "session.text.ended": {
        const sessionId = String(data.sessionID ?? "");
        const text = String(data.text ?? "");
        if (sessionId && text) {
          this.handlers.onTextEnded(sessionId, text);
        }
        break;
      }
      case "session.tool.input.started": {
        // Tool names ONLY arrive on session.tool.input.started in OpenCode V2
        const sessionId = String(data.sessionID ?? "");
        const id = String(data.id ?? "");
        const name = String(data.name ?? "tool");
        if (sessionId && id) {
          this.toolNames.set(`${sessionId}:${id}`, name);
          this.handlers.onToolStarted(sessionId, name);
        }
        break;
      }
      case "session.tool.called": {
        const sessionId = String(data.sessionID ?? "");
        const id = String(data.id ?? "");
        const name = this.toolNames.get(`${sessionId}:${id}`) ?? "tool";
        if (sessionId) {
          this.handlers.onToolStarted(sessionId, name);
        }
        break;
      }
      case "session.tool.success":
      case "session.tool.failed": {
        const sessionId = String(data.sessionID ?? "");
        const id = String(data.id ?? "");
        const key = `${sessionId}:${id}`;
        const name = this.toolNames.get(key) ?? "tool";
        this.toolNames.delete(key);
        if (sessionId) {
          this.handlers.onToolFinished(
            sessionId,
            name,
            type === "session.tool.success",
          );
        }
        break;
      }
      case "session.idle": {
        const sessionId = String(data.sessionID ?? "");
        if (sessionId) this.handlers.onSessionIdle(sessionId);
        break;
      }
      case "session.execution.failed": {
        const sessionId = String(data.sessionID ?? "");
        const errObj = data.error as Record<string, unknown> | undefined;
        const msg = String(errObj?.message ?? "Execution failed");
        if (sessionId) this.handlers.onSessionFailed(sessionId, msg);
        break;
      }
      case "session.execution.interrupted": {
        const sessionId = String(data.sessionID ?? "");
        const reason = String(data.reason ?? "user");
        if (sessionId) this.handlers.onSessionInterrupted(sessionId, reason);
        break;
      }
      case "permission.asked": {
        const id = String(data.id ?? "");
        const sessionID = String(data.sessionID ?? "");
        const action = String(data.action ?? "unknown");
        const resources = Array.isArray(data.resources)
          ? data.resources.map(String)
          : [];
        const save = Array.isArray(data.save)
          ? data.save.map(String)
          : undefined;
        const message =
          typeof data.message === "string" ? data.message : undefined;
        if (id && sessionID) {
          this.handlers.onPermissionAsked({
            id,
            sessionID,
            action,
            resources,
            save,
            message,
          });
        }
        break;
      }
      case "permission.replied": {
        const sessionId = String(data.sessionID ?? "");
        const requestId = String(data.requestID ?? "");
        if (sessionId && requestId) {
          this.handlers.onPermissionReplied(sessionId, requestId);
        }
        break;
      }
      case "form.created": {
        const form = data.form as Record<string, unknown> | undefined;
        if (!form) break;
        const id = String(form.id ?? "");
        const sessionID = String(form.sessionID ?? "");
        const title = String(form.title ?? "Input required");
        const fields = Array.isArray(form.fields)
          ? (form.fields as Record<string, unknown>[])
          : [];
        if (id && sessionID) {
          this.handlers.onFormCreated({ id, sessionID, title, fields });
        }
        break;
      }
      case "form.replied":
      case "form.cancelled": {
        const sessionId = String(data.sessionID ?? "");
        const formId = String(data.formID ?? "");
        if (sessionId && formId) {
          this.handlers.onFormSettled(sessionId, formId);
        }
        break;
      }
      default:
        break;
    }
  }
}
