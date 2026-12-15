# opencode-telegram

Self-hosted **OpenCode V2** remote coding server controlled via **Telegram Forum Topics** on single-node Kubernetes (`k3s`, `microk8s`, or `k3d`; `linux/amd64`).

## Architecture

- **Zero exposed inbound ports:** `telegram-bot` uses outbound Telegram long polling (`grammY`) and talks to `opencode-server` (`opencode serve`) over an internal Kubernetes `ClusterIP` Service (`:4096`).
- **1 Forum Topic = 1 Task = 1 OpenCode Session = 1 Git Worktree:** Parallel tasks on the same repository execute in isolated worktrees under `/workspaces/.worktrees/<repo>/<task>`.
- **2 independent single-replica Deployments (`strategy: Recreate`):**
  - `opencode-server` (`debian:bookworm-slim` multi-stage glibc, UID `10001`): `opencode serve`, GitHub Copilot OAuth, official remote GitHub MCP, Python (`python3` + `uv` + `ruff`), Go, Rust (`rustc`, `cargo`, `clippy`, `rustfmt`, `lld`), Helm, `git`, `gh`.
  - `telegram-bot` (`gcr.io/distroless/cc-debian13:nonroot`, UID `65532`): compiled Bun binary (`@opencode/client`, `grammY`, `bun:sqlite` WAL) with no shell, read-only root filesystem, and internal `:8080/healthz` + `/readyz` HTTP probes.

## Quick Start (Host & Cluster Setup)

### 1. Remote Host Prerequisites (`linux/amd64`)

Verify CPU AVX support (required by Bun/OpenCode) and raise host `inotify` limits for multi-worktree builds:

```bash
grep -owE 'avx|avx2' /proc/cpuinfo | head -n 1

sudo tee /etc/sysctl.d/99-opencode-k8s.conf <<'EOF'
fs.inotify.max_user_watches = 1048576
fs.inotify.max_user_instances = 2048
fs.inotify.max_queued_events = 65536
vm.max_map_count = 262144
EOF
sudo sysctl --system
```

Install native `k3s` without public ingress/LB:

```bash
curl -sfL https://get.k3s.io | sh -s - --disable traefik --disable servicelb
```

### 2. Telegram Supergroup Setup

1. Create a bot via `@BotFather` and run `/setprivacy` -> **Disable**.
2. Create a private Telegram Supergroup with just yourself + the bot, enable **Topics**.
3. Promote the bot to **Administrator** with **Manage Topics** (`can_manage_topics`) enabled.
4. Keep your own **Remain Anonymous** admin toggle **OFF** so `ctx.from.id` matches your numeric user ID.

### 3. Secrets & Deploy

Copy `k8s/secrets.example.yaml` to an out-of-band file (never commit it) and create secrets cleanly with zero trailing newlines:

```bash
kubectl apply -f k8s/namespace.yaml

# Private GHCR pull secret (PAT with read:packages only)
kubectl -n opencode create secret docker-registry ghcr-pull-secret \
  --docker-server=ghcr.io \
  --docker-username=PyDataBlog \
  --docker-password='<GHCR_READ_PAT>'

# Server & bot secrets (use printf '%s' so no trailing newline enters headers)
kubectl -n opencode create secret generic opencode-server-secrets \
  --from-literal=opencode_password="$(openssl rand -base64 32 | tr -d '\r\n')" \
  --from-literal=github_pat='<FINE_GRAINED_GITHUB_PAT>'

kubectl -n opencode create secret generic telegram-bot-secrets \
  --from-literal=opencode_password='<SAME_OPENCODE_PASSWORD>' \
  --from-literal=telegram_bot_token='<TELEGRAM_BOT_TOKEN>' \
  --from-literal=allowed_telegram_user_id='<YOUR_NUMERIC_USER_ID>' \
  --from-literal=allowed_telegram_chat_id='<SUPERGROUP_NEGATIVE_CHAT_ID>'

kubectl apply -k k8s/
kubectl -n opencode rollout status deploy/opencode-server deploy/telegram-bot
```

### 4. Authenticate GitHub Copilot OAuth

Either run `/login copilot` inside the Telegram General topic (sends device code + verification link to your phone) or once via terminal:

```bash
kubectl -n opencode exec -it deploy/opencode-server -- opencode auth login github-copilot
```

### 5. Optional Laptop Access (OpenCode Web / TUI)

```bash
kubectl -n opencode port-forward svc/opencode-server 4096:4096
OPENCODE_PASSWORD='<OPENCODE_PASSWORD>' opencode --server http://127.0.0.1:4096
```

## Telegram Commands

- **General topic (Control Plane):** `/repos`, `/clone <owner/repo>`, `/task <repo> <slug> [branch]`, `/login copilot`, `/status`
- **Task topics:** Send prompts directly, or run `/agent [build|plan]`, `/model [provider/model]`, `/diff`, `/undo`, `/compact`, `/stop`, `/done`

## Local Verification

```bash
cd bot && bun install --frozen-lockfile && bun run typecheck && bun test
bun run bot/scripts/validate-config.ts
kustomize build k8s/ >/dev/null
```

See `AGENTS.md` for architecture invariants, CI/Release Please workflow rules, and the `.opencode/agents/` review team.
