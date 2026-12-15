import { describe, expect, test } from "bun:test";
import type { OpenCodeClient } from "@opencode/client";
import {
  EventSupervisor,
  isAlreadySettledError,
  isWorktreeForceRequired,
} from "../src/opencode.ts";

describe("EventSupervisor & error classifiers", () => {
  test("maps tool name from session.tool.input.started through called and success", () => {
    const events: string[] = [];
    const supervisor = new EventSupervisor({} as OpenCodeClient, {
      onServerConnected: () => events.push("connected"),
      onTextDelta: (s, d) => events.push(`delta:${s}:${d}`),
      onTextEnded: () => {},
      onToolStarted: (s, name) => events.push(`tool-start:${s}:${name}`),
      onToolFinished: (s, name, ok) =>
        events.push(`tool-end:${s}:${name}:${ok}`),
      onSessionIdle: (s) => events.push(`idle:${s}`),
      onSessionFailed: () => {},
      onSessionInterrupted: () => {},
      onPermissionAsked: () => {},
      onPermissionReplied: () => {},
      onFormCreated: () => {},
      onFormSettled: () => {},
      onLocationShutdown: () => {},
    });

    supervisor.dispatchSync({
      type: "session.tool.input.started",
      data: { sessionID: "ses_1", id: "call_9", name: "shell" },
    });
    supervisor.dispatchSync({
      type: "session.tool.called",
      data: { sessionID: "ses_1", id: "call_9", input: {} },
    });
    supervisor.dispatchSync({
      type: "session.tool.success",
      data: { sessionID: "ses_1", id: "call_9", content: [] },
    });
    supervisor.dispatchSync({
      type: "session.idle",
      data: { sessionID: "ses_1" },
    });

    expect(events).toEqual([
      "tool-start:ses_1:shell",
      "tool-start:ses_1:shell",
      "tool-end:ses_1:shell:true",
      "idle:ses_1",
    ]);
  });

  test("identifies WorktreeError forceRequired and settled errors", () => {
    expect(
      isWorktreeForceRequired({
        _tag: "WorktreeError",
        data: { message: "Uncommitted changes", forceRequired: true },
      }),
    ).toBe(true);
    expect(
      isAlreadySettledError({ _tag: "FormAlreadySettledError" }),
    ).toBe(true);
    expect(
      isAlreadySettledError({ _tag: "PermissionNotFoundError" }),
    ).toBe(true);
  });
});
