# opencode-telegram

Self-hosted **OpenCode V2** remote coding server controlled via **Telegram Forum Topics** on single-node Kubernetes (`k3s`, `microk8s`, or `k3d`; `linux/amd64`).

**Documentation:** [pydatablog.github.io/opencode-telegram](https://pydatablog.github.io/opencode-telegram/)

## Highlights

- **Zero exposed inbound ports by default:** `telegram-bot` uses outbound Telegram long polling (`grammY`) and talks to `opencode-server` (`opencode serve`) over an internal `ClusterIP` Service (`:4096`) isolated by `NetworkPolicy`.
- **1 Forum Topic = 1 Task = 1 OpenCode Session = 1 Git Worktree:** Parallel tasks on the same repository run in isolated worktrees under `/workspaces/.worktrees/<repo>/<task>`.
- **2 hardened single-replica Deployments (`strategy: Recreate`):** Non-root Debian glibc multi-runtime server (`opencode-server`) and shell-less distroless Bun bot (`telegram-bot`).

## Documentation

| Guide | File |
| :--- | :--- |
| Getting Started (`k3s`, Telegram, Secrets, Copilot OAuth) | [docs/getting-started.md](docs/getting-started.md) |
| Architecture & Security | [docs/architecture.md](docs/architecture.md) |
| Optional Remote Access (Tailscale, Envoy Gateway & Local `nip.io`) | [docs/ingress.md](docs/ingress.md) |
| Operations, Commands & Troubleshooting | [docs/operations.md](docs/operations.md) |
| Local Verification, Contributing & CI | [docs/contributing.md](docs/contributing.md) |

See [AGENTS.md](AGENTS.md) for engineering invariants and [CHANGELOG.md](CHANGELOG.md) for release history.
