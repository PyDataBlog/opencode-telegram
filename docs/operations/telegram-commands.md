# Telegram Commands

## General Topic (Control Plane)

| Command | Description |
| :--- | :--- |
| `/repos` | List repositories cloned under `/workspaces` |
| `/clone <owner/repo>` | Clone a GitHub repository (validated against strict `owner/repo` regex) |
| `/task <repo> <slug> [branch]` | Create a Git worktree, OpenCode session, and dedicated Forum Topic |
| `/login copilot` | Start GitHub Copilot OAuth device login flow |
| `/status` | Show server connectivity, active sessions, and topic bindings |

## Task Topics

Send normal messages directly as prompts, or use topic commands:

| Command | Description |
| :--- | :--- |
| `/agent [build\|plan]` | Show or switch the active OpenCode agent |
| `/model [provider/model]` | Show or switch the active model |
| `/diff` | Inspect current worktree diff |
| `/undo` | Revert the last turn |
| `/compact` | Compact session context |
| `/stop` | Interrupt an in-progress turn |
| `/done` | Archive/delete session, unbind topic, and clean up the Git worktree |
