import { OpenCode, type OpenCodeClient } from "@opencode/client";

const SUBSCRIBED_EVENT_TYPES = [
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

export function createOpenCodeClient(
  baseUrl: string,
  password: string,
): OpenCodeClient {
  const token = Buffer.from(`opencode:${password}`, "utf8").toString("base64");
  return OpenCode.make({
    baseUrl,
    headers: { authorization: `Basic ${token}` },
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
  if (getErrorTag(err) === "WorktreeError") {
    const data = rec.data as Record<string, unknown> | undefined;
    if (data?.forceRequired === true || rec.forceRequired === true) return true;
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

  constructor(client: OpenCodeClient, handlers: EventHandlers) {
    this.client = client;
    this.handlers = handlers;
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
        } catch (err) {
          console.warn(
            "[sse] liveness probe failed; forcing reconnect:",
            formatError(err),
          );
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
    if (typeof type !== "string") return;

    if (type === "server.connected") {
      this.handlers.onServerConnected();
      return;
    }
    if (type === "location.shutdown") {
      this.handlers.onLocationShutdown();
      return;
    }

    const data = event.data as Record<string, unknown> | undefined;
    if (!data) return;

    if (type === "form.created") {
      const form = data.form as Record<string, unknown> | undefined;
      if (!form) return;
      const id = String(form.id ?? "");
      const sessionID = String(form.sessionID ?? "");
      const title = String(form.title ?? "Input required");
      const fields = Array.isArray(form.fields)
        ? (form.fields as Record<string, unknown>[])
        : [];
      if (id && sessionID) {
        this.handlers.onFormCreated({ id, sessionID, title, fields });
      }
      return;
    }

    const sessionId = String(data.sessionID ?? "");
    if (!sessionId) return;

    switch (type) {
      case "session.text.delta": {
        const delta = String(data.delta ?? "");
        if (delta) this.handlers.onTextDelta(sessionId, delta);
        break;
      }
      case "session.text.ended": {
        const text = String(data.text ?? "");
        if (text) this.handlers.onTextEnded(sessionId, text);
        break;
      }
      case "session.tool.input.started": {
        // Tool names ONLY arrive on session.tool.input.started in OpenCode V2
        const id = String(data.id ?? "");
        const name = String(data.name ?? "tool");
        if (id) {
          this.toolNames.set(`${sessionId}:${id}`, name);
          this.handlers.onToolStarted(sessionId, name);
        }
        break;
      }
      case "session.tool.called": {
        const name =
          this.toolNames.get(`${sessionId}:${String(data.id ?? "")}`) ?? "tool";
        this.handlers.onToolStarted(sessionId, name);
        break;
      }
      case "session.tool.success":
      case "session.tool.failed": {
        const key = `${sessionId}:${String(data.id ?? "")}`;
        const name = this.toolNames.get(key) ?? "tool";
        this.toolNames.delete(key);
        this.handlers.onToolFinished(
          sessionId,
          name,
          type === "session.tool.success",
        );
        break;
      }
      case "session.idle":
        this.handlers.onSessionIdle(sessionId);
        break;
      case "session.execution.failed": {
        const errObj = data.error as Record<string, unknown> | undefined;
        this.handlers.onSessionFailed(
          sessionId,
          String(errObj?.message ?? "Execution failed"),
        );
        break;
      }
      case "session.execution.interrupted":
        this.handlers.onSessionInterrupted(
          sessionId,
          String(data.reason ?? "user"),
        );
        break;
      case "permission.asked": {
        const id = String(data.id ?? "");
        if (!id) break;
        this.handlers.onPermissionAsked({
          id,
          sessionID: sessionId,
          action: String(data.action ?? "unknown"),
          resources: Array.isArray(data.resources)
            ? data.resources.map(String)
            : [],
          save: Array.isArray(data.save) ? data.save.map(String) : undefined,
          message: typeof data.message === "string" ? data.message : undefined,
        });
        break;
      }
      case "permission.replied": {
        const requestId = String(data.requestID ?? "");
        if (requestId) this.handlers.onPermissionReplied(sessionId, requestId);
        break;
      }
      case "form.replied":
      case "form.cancelled": {
        const formId = String(data.formID ?? "");
        if (formId) this.handlers.onFormSettled(sessionId, formId);
        break;
      }
      default:
        break;
    }
  }
}
