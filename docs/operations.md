# Operations & Commands

## Telegram Commands

### General Topic (Control Plane)

| Command | Description |
| :--- | :--- |
| `/repos` | List repositories cloned under `/workspaces` |
| `/clone <owner/repo>` | Clone a GitHub repository (strict `owner/repo` regex) |
| `/task <repo> <slug> [branch]` | Create a Git worktree, OpenCode session, and dedicated Forum Topic |
| `/login copilot` | Start GitHub Copilot OAuth device login flow |
| `/status` | Show server connectivity, active sessions, and topic bindings |

### Task Topics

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

## Upgrades & Rollbacks

Release Please tags releases and publishes images to public GHCR (`ghcr.io/pydatablog/opencode-telegram-server` and `ghcr.io/pydatablog/opencode-telegram-bot`).

Update the pinned tags in `k8s/base/kustomization.yaml` (overlays inherit base image tags automatically):

```bash
cd k8s/base
kustomize edit set image ghcr.io/pydatablog/opencode-telegram-bot=ghcr.io/pydatablog/opencode-telegram-bot:<TAG>
kustomize edit set image ghcr.io/pydatablog/opencode-telegram-server=ghcr.io/pydatablog/opencode-telegram-server:<TAG>
kubectl apply -k .
kubectl -n opencode rollout status deploy/opencode-server deploy/telegram-bot
```

> [!NOTE]
> Both Deployments use `strategy: Recreate` so SQLite locks and Telegram long polling never overlap during rollouts.

Rollback to the previous revision:

```bash
kubectl -n opencode rollout undo deploy/telegram-bot
kubectl -n opencode rollout undo deploy/opencode-server
```

## Troubleshooting

- **`SIGILL` on startup:** Bun and OpenCode on `linux/amd64` require CPU `avx`/`avx2` (see [Host Prerequisites](./getting-started.md#1-host-prerequisites-k3s)).
- **Permission denied on PVC mounts:** Check `fix-pvc-perms` init container logs:
  ```bash
  kubectl -n opencode logs deploy/opencode-server -c fix-pvc-perms
  kubectl -n opencode logs deploy/telegram-bot -c fix-pvc-perms
  ```
- **Bot ignores topic messages:** Verify `/setprivacy` is Disabled, **Manage Topics** is granted, **Remain Anonymous** is OFF, and Secret values have no trailing newlines (see [Telegram Supergroup Setup](./getting-started.md#2-telegram-supergroup-setup)).
- **Copilot OAuth expired:** Re-run `/login copilot` or `kubectl exec` login (see [Copilot OAuth](./getting-started.md#4-copilot-oauth-optional-laptop-access)).
