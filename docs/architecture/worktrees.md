# Worktrees & Sessions

Every coding task follows a strict 1-to-1 mapping:

**1 Telegram Forum Topic = 1 Task = 1 OpenCode Session = 1 Git Worktree**

## Lifecycle

1. **Create (`/task <repo> <slug> [branch]` in General):**
   - Resolves `projectID` via `location.get`.
   - Creates an isolated Git worktree under `/workspaces/.worktrees/<repo>/<task>` (kept on `opencode-workspaces`, never on `opencode-data`).
   - Creates an OpenCode session bound to the worktree directory and opens a matching Forum Topic.
2. **Work (inside the task topic):**
   - Prompts stream back through a centralized per-supergroup token bucket (`<= 16 req/min`) with P0 (approvals/finals/control) and coalesced P1 (drafts) lanes.
   - Multiple tasks on the same repository run concurrently without stomping on each other's working tree.
3. **Teardown (`/done` in the task topic):**
   - Interrupts any active turn, archives/deletes the session, unbinds the topic, and removes the worktree with `force: false`.
   - If uncommitted changes exist (`forceRequired === true`), the bot asks for explicit confirmation before forcing removal.
