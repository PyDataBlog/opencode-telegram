# Topology & Storage

`opencode-telegram` runs two independent single-replica Kubernetes Deployments in the `opencode` namespace, both using `strategy: Recreate` to honor SQLite single-writer locks and Telegram's single long-poller constraint.

## Workloads

| Deployment | Base Image & UID | Purpose | Ports |
| :--- | :--- | :--- | :--- |
| `opencode-server` | Multi-stage `debian:bookworm-slim` (glibc), UID `10001`, `tini` PID 1 | Runs `opencode serve`, GitHub Copilot OAuth, remote GitHub MCP, and toolchains (Python `uv`/`ruff`, Go, Rust + `lld`, Helm, `git`, `gh`) | `ClusterIP :4096` |
| `telegram-bot` | `gcr.io/distroless/cc-debian13:nonroot`, UID `65532` | Standalone compiled Bun binary (`grammY`, `@opencode/client`, `bun:sqlite` WAL) | Pod-internal `:8080/healthz`, `/readyz` |

## Persistent Volumes (`ReadWriteOnce`)

- `opencode-data` (`30Gi`, `/data/opencode`) — OpenCode SQLite database, OAuth tokens, XDG state/share.
- `opencode-workspaces` (`100Gi`, `/workspaces`) — Cloned repositories and isolated Git worktrees (`/workspaces/.worktrees`).
- `opencode-toolchain-cache` (`40Gi`, `/cache`) — Shared Cargo, Go, `uv`, Helm, and XDG caches.
- `telegram-bot-state` (`2Gi`, `/data/bot`) — Bot SQLite WAL database mapping topics, sessions, and pending approvals.

Because `local-path` and `microk8s-hostpath` skip kubelet `fsGroup` recursive ownership changes, each Deployment runs an idempotent `initContainer` (`CHOWN` + `FOWNER` only) to align PVC ownership (`10001:10001` for `opencode-server`, `65532:65532` for `telegram-bot`).
