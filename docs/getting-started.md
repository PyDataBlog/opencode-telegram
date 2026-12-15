# Getting Started

`opencode-telegram` targets single-node Kubernetes (`k3s`, `microk8s`, or `k3d`) on `linux/amd64`.

## 1. Host Prerequisites & `k3s`

Verify CPU `avx`/`avx2` support (required by Bun and OpenCode V2 on `linux/amd64`) and raise host `inotify` limits for multi-worktree builds:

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

For the default zero-exposed-ports deployment, install native `k3s` without public ingress or LoadBalancer controllers (if you plan to use the optional Gateway API overlay, see [Ingress & Gateway API](./ingress.md) instead):

```bash
curl -sfL https://get.k3s.io | sh -s - --disable traefik --disable servicelb
```

## 2. Telegram Supergroup Setup

1. Create a bot via `@BotFather` and save the bot token.
2. In `@BotFather`, run `/setprivacy` → **Disable** so the bot can read messages posted in Forum Topics.
3. Create a private Telegram Supergroup containing only yourself and the bot, then enable **Topics**.
4. Promote the bot to **Administrator** with **Manage Topics** (`can_manage_topics`) enabled.
5. Keep your own **Remain Anonymous** admin toggle **OFF** so `ctx.from.id` matches your numeric user ID.

> [!NOTE]
> Both `ALLOWED_TELEGRAM_USER_ID` and `ALLOWED_TELEGRAM_CHAT_ID` are enforced by the bot's first middleware. Supergroup chat IDs are negative integers (for example, `-1001234567890`).

## 3. Secrets & Deploy

> [!WARNING]
> Never commit real Kubernetes `Secret` manifests, `.env` files, or PATs. Always create secrets out-of-band with zero trailing newlines.

Use a **fine-grained GitHub PAT** scoped strictly to selected repositories with `Contents`, `Pull requests`, and `Issues` only (no `Workflows`, `Administration`, or repository deletion permissions):

```bash
kubectl apply -f k8s/base/namespace.yaml

OPENCODE_PASSWORD="$(openssl rand -base64 32 | tr -d '\r\n')"

kubectl -n opencode create secret generic opencode-server-secrets \
  --from-literal=opencode_password="$OPENCODE_PASSWORD" \
  --from-literal=github_pat='<FINE_GRAINED_GITHUB_PAT>'

kubectl -n opencode create secret generic telegram-bot-secrets \
  --from-literal=opencode_password="$OPENCODE_PASSWORD" \
  --from-literal=telegram_bot_token='<TELEGRAM_BOT_TOKEN>' \
  --from-literal=allowed_telegram_user_id='<YOUR_NUMERIC_USER_ID>' \
  --from-literal=allowed_telegram_chat_id='<SUPERGROUP_NEGATIVE_CHAT_ID>'

kubectl apply -k k8s/base
kubectl -n opencode rollout status deploy/opencode-server deploy/telegram-bot
```

## 4. Copilot OAuth & Optional Laptop Access

Authenticate GitHub Copilot OAuth (persists on `opencode-data` under `/data/opencode`):

- **Via Telegram:** Send `/login copilot` in the **General** topic and complete the device verification flow.
- **Via `kubectl`:**
  ```bash
  kubectl -n opencode exec -it deploy/opencode-server -- opencode auth login github-copilot
  ```

For occasional laptop Web UI / TUI access without exposing an ingress:

```bash
kubectl -n opencode port-forward svc/opencode-server 4096:4096
OPENCODE_PASSWORD='<OPENCODE_PASSWORD>' opencode --server http://127.0.0.1:4096
```

Next: [Operations & Commands](./operations.md) or [Optional Ingress & Gateway API](./ingress.md).
