# opencode-telegram

Self-hosted **OpenCode V2** remote coding server controlled via **Telegram Forum Topics** on single-node Kubernetes (`k3s`, `microk8s`, or `k3d`; `linux/amd64`).

**Documentation:** [pydatablog.github.io/opencode-telegram](https://pydatablog.github.io/opencode-telegram/)

## Highlights

- **Zero exposed inbound ports by default:** `telegram-bot` uses outbound Telegram long polling (`grammY`) and talks to `opencode-server` (`opencode serve`) over an internal `ClusterIP` Service (`:4096`) isolated by `NetworkPolicy`.
- **1 Forum Topic = 1 Task = 1 OpenCode Session = 1 Git Worktree:** Parallel tasks on the same repository run in isolated worktrees under `/workspaces/.worktrees/<repo>/<task>`.
- **2 hardened single-replica Deployments (`strategy: Recreate`):**
  - `opencode-server` (`debian:bookworm-slim` glibc, UID `10001`): `opencode serve`, GitHub Copilot OAuth, remote GitHub MCP, Python (`uv`/`ruff`), Go, Rust (`lld`), Helm, `git`, `gh`.
  - `telegram-bot` (`gcr.io/distroless/cc-debian13:nonroot`, UID `65532`): compiled Bun binary with read-only root filesystem and internal `:8080/healthz` + `/readyz` probes.

## Documentation Map

| Guide | Path |
| :--- | :--- |
| Host Prerequisites & `k3s` | [docs/getting-started/prerequisites.md](docs/getting-started/prerequisites.md) |
| Telegram Supergroup Setup | [docs/getting-started/telegram-setup.md](docs/getting-started/telegram-setup.md) |
| Secrets & Deploy | [docs/getting-started/deploy.md](docs/getting-started/deploy.md) |
| Copilot OAuth & Laptop Access | [docs/getting-started/copilot-auth.md](docs/getting-started/copilot-auth.md) |
| Architecture & Security | [docs/architecture/overview.md](docs/architecture/overview.md) · [docs/architecture/security.md](docs/architecture/security.md) |
| Optional Ingress (Gateway API) | [docs/ingress/overview.md](docs/ingress/overview.md) · [docs/ingress/local-nip-io.md](docs/ingress/local-nip-io.md) |
| Telegram Commands & Ops | [docs/operations/telegram-commands.md](docs/operations/telegram-commands.md) · [docs/operations/troubleshooting.md](docs/operations/troubleshooting.md) |
| Local Development & CI | [docs/contributing/development.md](docs/contributing/development.md) · [docs/contributing/ci-release.md](docs/contributing/ci-release.md) |

## Quick Verification

```bash
cd bot && bun install --frozen-lockfile && bun run typecheck && bun test
bun run bot/scripts/validate-config.ts
kubectl kustomize k8s/base >/dev/null
kubectl kustomize k8s/overlays/gateway >/dev/null
kubectl kustomize k8s/overlays/local-nipio >/dev/null
cd docs && npm ci && npm run build
```

See [AGENTS.md](AGENTS.md) for architecture invariants and [CHANGELOG.md](CHANGELOG.md) for release history.
