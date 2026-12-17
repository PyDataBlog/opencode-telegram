# Operations & Commands

## Telegram Commands

### Control Plane & Global Commands

`/clone` and `/task` are restricted to the **General** topic; `/help`, `/status`, `/repos`, and `/login` work in any topic.

| Command | Description |
| :--- | :--- |
| `/help` | Show available Control Plane and Task Topic commands |
| `/repos` | List repositories cloned under `/workspaces` |
| `/clone <owner/repo>` | Clone a GitHub repository into `/workspaces` (General topic only; strict `owner/repo` regex) |
| `/task <repo> <slug> [branch]` | Create a Git worktree, OpenCode session, and dedicated Forum Topic (General topic only) |
| `/login copilot` | Start GitHub Copilot OAuth device login flow |
| `/status` | In General: list active tasks & pending interactions from `bot.db`; in a Task Topic: show session `running`/`idle` state and worktree path |

### Task Topics

Send normal messages directly as prompts, or use topic commands:

| Command | Description |
| :--- | :--- |
| `/agent [build\|plan]` | Show or switch the active OpenCode agent |
| `/model [provider/model]` | Show or switch the active model |
| `/diff` | Inspect current worktree diff |
| `/undo` | Revert the last turn and files |
| `/compact` | Compact session context |
| `/stop` | Interrupt an in-progress turn |
| `/done` | Interrupt active turn, archive session, remove Git worktree, unbind topic, and close Forum Topic |

## Optional Bot Environment Variables

Override any of these on `Deployment/telegram-bot` via a Kustomize patch (`bot/src/config.ts`):

| Variable | Default | Purpose |
| :--- | :--- | :--- |
| `ALLOWED_GITHUB_OWNERS` | *(empty — any owner)* | Comma-separated, case-insensitive GitHub owner allowlist for `/clone <owner/repo>` |
| `PERMISSION_TTL_MINUTES` | `15` | Minutes before pending Telegram permission/form prompts auto-expire and reject |
| `LOG_LEVEL` | `info` | Set to `debug` to log dropped unauthorized Telegram updates |

## Upgrades & Rollbacks

Release Please tags releases, publishes images to public GHCR (`ghcr.io/pydatablog/opencode-telegram-server` and `ghcr.io/pydatablog/opencode-telegram-bot`), and **automatically syncs image tags** in `k8s/base/`.

- **Remote Kustomize base:** Bump `?ref=vX.Y.Z` in your site `kustomization.yaml` and run `kubectl apply -k .`.
- **Local clone:**
  ```bash
  git pull && kubectl apply -k k8s/base # or k8s/overlays/<name>
  kubectl -n opencode rollout status deploy/opencode-server deploy/telegram-bot
  ```
- *(To pin an unreleased `sha-*` or custom tag, use `cd k8s/base && kustomize edit set image ...`.)*

> [!NOTE]
> Both Deployments use `strategy: Recreate` so SQLite locks and Telegram long polling never overlap during rollouts.

Rollback to the previous revision:

```bash
kubectl -n opencode rollout undo deploy/telegram-bot
kubectl -n opencode rollout undo deploy/opencode-server
```

## Troubleshooting

- **`SIGILL` on startup:** Bun and OpenCode on `linux/amd64` require CPU `avx`/`avx2` (see [Getting Started](./getting-started.md)).
- **Permission denied on PVC mounts:** Check `fix-pvc-perms` init container logs:
  ```bash
  kubectl -n opencode logs deploy/opencode-server -c fix-pvc-perms
  kubectl -n opencode logs deploy/telegram-bot -c fix-pvc-perms
  ```
- **Bot ignores topic messages:** Verify `/setprivacy` is Disabled, **Manage Topics** is granted, **Remain Anonymous** is OFF, and Secret values have no trailing newlines (see [Getting Started](./getting-started.md)).
- **Copilot OAuth expired:** Re-run `/login copilot` or `kubectl exec` login (see [Getting Started](./getting-started.md)).
