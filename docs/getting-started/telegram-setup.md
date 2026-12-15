# Telegram Supergroup Setup

`opencode-telegram` uses a private Telegram Supergroup with **Forum Topics** enabled: the **General** topic acts as the Control Plane, and each coding task gets its own topic.

## Steps

1. Create a bot via `@BotFather` and save the bot token.
2. In `@BotFather`, run `/setprivacy` and select **Disable** so the bot can read prompts posted in Forum Topics.
3. Create a private Telegram Supergroup containing only yourself and the bot, then enable **Topics** in Group Settings.
4. Promote the bot to **Administrator** with **Manage Topics** (`can_manage_topics`) enabled.
5. Keep your own **Remain Anonymous** admin toggle **OFF** so `ctx.from.id` matches your numeric Telegram user ID.

> [!NOTE]
> Both `ALLOWED_TELEGRAM_USER_ID` and `ALLOWED_TELEGRAM_CHAT_ID` are enforced by the bot's first middleware. Supergroup chat IDs are negative integers (for example, `-1001234567890`).

Next: [Secrets & Deploy](./deploy.md).
