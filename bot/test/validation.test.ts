import { describe, expect, test } from "bun:test";
import {
  assertPathInside,
  buildHardenedCloneCommand,
  buildWorktreeParentDir,
  extractDeviceCode,
  parseCloneTarget,
  redactSecrets,
  sanitizeTaskSlug,
  validateBranchName,
} from "../src/validation.ts";

describe("validation", () => {
  test("parseCloneTarget accepts valid owner/repo and rejects URLs/traversal", () => {
    const ok = parseCloneTarget("PyDataBlog/opencode-telegram", "/workspaces");
    expect(ok.httpsUrl).toBe(
      "https://github.com/PyDataBlog/opencode-telegram.git",
    );
    expect(ok.targetDir).toBe("/workspaces/opencode-telegram");

    expect(() =>
      parseCloneTarget("https://github.com/PyDataBlog/repo", "/workspaces"),
    ).toThrow();
    expect(() =>
      parseCloneTarget("file:///etc/passwd", "/workspaces"),
    ).toThrow();
    expect(() => parseCloneTarget("owner/..", "/workspaces")).toThrow();
    expect(() =>
      parseCloneTarget("owner/--upload-pack=evil", "/workspaces"),
    ).toThrow();
    expect(() =>
      parseCloneTarget("other/repo", "/workspaces", ["pydatablog"]),
    ).toThrow();
  });

  test("sanitizeTaskSlug & buildWorktreeParentDir block traversal", () => {
    expect(sanitizeTaskSlug("Fix Auth Bug!")).toBe("fix-auth-bug");
    expect(() => sanitizeTaskSlug("...")).toThrow();
    expect(buildWorktreeParentDir("/workspaces/.worktrees", "my-repo")).toBe(
      "/workspaces/.worktrees/my-repo",
    );
    expect(() =>
      assertPathInside("/workspaces/.worktrees", "/workspaces/escape"),
    ).toThrow();
  });

  test("validateBranchName rejects git option injection and bad refs", () => {
    expect(validateBranchName("feat/telegram-bot")).toBe("feat/telegram-bot");
    expect(() => validateBranchName("--exec=sh")).toThrow();
    expect(() => validateBranchName("main..evil")).toThrow();
    expect(() => validateBranchName("refs/heads/foo.lock")).toThrow();
  });

  test("redactSecrets strips GitHub, OpenAI, Bearer, and Telegram tokens", () => {
    const sample =
      "pat=github_pat_1234567890abcdefghijklmno auth=Bearer supersecrettokenvalue12345 bot=123456789:ABCDEFGHIJKLMNOPQRSTUVWXYZ1234567";
    const cleaned = redactSecrets(sample);
    expect(cleaned).not.toContain("github_pat_");
    expect(cleaned).not.toContain("supersecrettokenvalue12345");
    expect(cleaned).not.toContain("ABCDEFGHIJKLMNOPQRSTUVWXYZ1234567");
  });

  test("extractDeviceCode parses Copilot device codes", () => {
    expect(
      extractDeviceCode("Visit https://github.com/login/device and enter ABCD-1234."),
    ).toBe("ABCD-1234");
    expect(extractDeviceCode("No code here")).toBeUndefined();
  });

  test("buildHardenedCloneCommand disables dangerous git protocols and hooks", () => {
    const target = parseCloneTarget("PyDataBlog/demo", "/workspaces");
    const cmd = buildHardenedCloneCommand(target);
    expect(cmd).toContain("protocol.file.allow=never");
    expect(cmd).toContain("protocol.ext.allow=never");
    expect(cmd).toContain("core.hooksPath=/dev/null");
    expect(cmd).toContain("clone -- https://github.com/PyDataBlog/demo.git");
  });
});
