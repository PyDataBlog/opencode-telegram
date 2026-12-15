import { readFileSync } from "node:fs";

export interface BotConfig {
  readonly telegramBotToken: string;
  readonly allowedUserId: number;
  readonly allowedChatId: number;
  readonly opencodeBaseUrl: string;
  readonly opencodePassword: string;
  readonly workspacesRoot: string;
  readonly worktreesRoot: string;
  readonly botDbPath: string;
  readonly healthPort: number;
  readonly permissionTtlMs: number;
  readonly allowedGithubOwners: readonly string[];
  readonly debug: boolean;
}

function readSecretOrEnv(envName: string, fileEnvName: string): string {
  const filePath = process.env[fileEnvName];
  if (filePath && filePath.trim() !== "") {
    return readFileSync(filePath, "utf8").replace(/[\r\n]+$/g, "");
  }
  const value = process.env[envName];
  if (value && value.trim() !== "") {
    return value.replace(/[\r\n]+$/g, "");
  }
  throw new Error(`Missing required secret: set ${fileEnvName} or ${envName}`);
}

function parseRequiredInt(raw: string, name: string): number {
  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed) || parsed === 0) {
    throw new Error(`Invalid integer for ${name}: "${raw}"`);
  }
  return parsed;
}

export function loadConfig(): BotConfig {
  const telegramBotToken = readSecretOrEnv(
    "TELEGRAM_BOT_TOKEN",
    "TELEGRAM_BOT_TOKEN_FILE",
  );
  const opencodePassword = readSecretOrEnv(
    "OPENCODE_PASSWORD",
    "OPENCODE_PASSWORD_FILE",
  );
  const allowedUserRaw = readSecretOrEnv(
    "ALLOWED_TELEGRAM_USER_ID",
    "ALLOWED_TELEGRAM_USER_ID_FILE",
  );
  const allowedChatRaw = readSecretOrEnv(
    "ALLOWED_TELEGRAM_CHAT_ID",
    "ALLOWED_TELEGRAM_CHAT_ID_FILE",
  );

  const workspacesRoot = (process.env.WORKSPACES_ROOT ?? "/workspaces").replace(
    /\/+$/,
    "",
  );
  const worktreesRoot = (
    process.env.WORKTREES_ROOT ?? `${workspacesRoot}/.worktrees`
  ).replace(/\/+$/, "");

  const allowedGithubOwners = (process.env.ALLOWED_GITHUB_OWNERS ?? "")
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);

  const healthPort = Number(process.env.HEALTH_PORT ?? "8080");
  if (!Number.isInteger(healthPort) || healthPort < 1 || healthPort > 65535) {
    throw new Error(`Invalid HEALTH_PORT: ${process.env.HEALTH_PORT}`);
  }

  const permissionTtlMinutes = Number(
    process.env.PERMISSION_TTL_MINUTES ?? "15",
  );
  if (!Number.isFinite(permissionTtlMinutes) || permissionTtlMinutes <= 0) {
    throw new Error("PERMISSION_TTL_MINUTES must be a positive number");
  }

  return {
    telegramBotToken,
    allowedUserId: parseRequiredInt(allowedUserRaw, "ALLOWED_TELEGRAM_USER_ID"),
    allowedChatId: parseRequiredInt(allowedChatRaw, "ALLOWED_TELEGRAM_CHAT_ID"),
    opencodeBaseUrl: (
      process.env.OPENCODE_BASE_URL ?? "http://opencode-server:4096"
    ).replace(/\/+$/, ""),
    opencodePassword,
    workspacesRoot,
    worktreesRoot,
    botDbPath: process.env.BOT_DB_PATH ?? "/data/bot/bot.db",
    healthPort,
    permissionTtlMs: Math.round(permissionTtlMinutes * 60_000),
    allowedGithubOwners,
    debug: (process.env.LOG_LEVEL ?? "").toLowerCase() === "debug",
  };
}
