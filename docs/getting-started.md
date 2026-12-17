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

For the default zero-exposed-ports deployment—and for the recommended **Tailscale** overlay—install native `k3s` without public ingress or LoadBalancer controllers (only the optional Envoy Gateway overlay requires `servicelb`; see [Remote Access & Ingress](./ingress.md)):

```bash
curl -sfL https://get.k3s.io | sh -s - --disable traefik --disable servicelb
```

## 2. Telegram Supergroup Setup

1. Create a bot via `@BotFather` and save the bot token.
2. In `@BotFather`, run `/setprivacy` → **Disable** so the bot can read messages posted in Forum Topics.
3. Create a private Telegram Supergroup containing only yourself and the bot, then enable **Topics**.
4. Promote the bot to **Administrator** with **Manage Topics** (`can_manage_topics`) enabled.
5. Keep your own **Remain Anonymous** admin toggle **OFF** so `ctx.from.id` matches your numeric user ID.
6. Before deploying the bot, send any test message in the General topic and look up your numeric user ID and negative supergroup chat ID:
   ```bash
   curl -s "https://api.telegram.org/bot<TELEGRAM_BOT_TOKEN>/getUpdates" \
     | jq '.result[-1].message | {user_id: .from.id, chat_id: .chat.id}'
   ```
   Confirm `chat_id` starts with `-100` and `user_id` is your personal numeric ID.

> [!NOTE]
> Both `ALLOWED_TELEGRAM_USER_ID` and `ALLOWED_TELEGRAM_CHAT_ID` are enforced by the bot's first middleware.

## 3. Secrets & Deploy

> [!WARNING]
> Never commit real Kubernetes `Secret` manifests, `.env` files, or PATs. Always create secrets out-of-band with zero trailing newlines.

Create a **fine-grained GitHub PAT** at **GitHub → Settings → Developer settings → Personal access tokens → Fine-grained tokens** scoped to **Only select repositories** with minimum permissions:
- `Metadata`: Read-only *(auto-selected)*
- `Contents`: **Read and write** *(Read-only if clone-only without pushes)*
- `Pull requests`: **Read and write**
- `Issues`: **Read and write**
- Keep `Workflows`, `Administration`, and deletion permissions **off**. This single mounted PAT powers `git`, `gh`, and the remote GitHub MCP server.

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

> [!CAUTION]
> Never run `kubectl delete -k k8s/base` on an active deployment—it deletes `Namespace/opencode`, all 4 PVCs (`opencode-workspaces`, `opencode-data`, `opencode-toolchain-cache`, `telegram-bot-state`), and out-of-band Secrets. On production `k3s` hosts (`local-path` defaults to `Delete`), set `persistentVolumeReclaimPolicy: Retain` on your bound PVs (`kubectl patch pv <PV_NAME> -p '{"spec":{"persistentVolumeReclaimPolicy":"Retain"}}'`).

### Customizing Without Cloning (Kustomize Remote Base)

You can deploy and customize `opencode-telegram` from your own site directory without cloning this repository by referencing a pinned release tag as a remote Kustomize base (use `//k8s/overlays/tailscale?ref=<TAG>` for Tailscale, or `//k8s/overlays/gateway?ref=<TAG>` for Envoy Gateway):

```yaml
# kustomization.yaml
apiVersion: kustomize.config.k8s.io/v1beta1
kind: Kustomization

# Release Please keeps base image tags in sync with each release tag.
# Add an `images:` block only if overriding to a custom or `sha-*` tag.
resources:
  - https://github.com/PyDataBlog/opencode-telegram//k8s/base?ref=v0.1.6

patches:
  # Example: scale down requests for a smaller VPS
  - target:
      kind: Deployment
      name: opencode-server
    patch: |
      - op: replace
        path: /spec/template/spec/containers/0/resources/requests/cpu
        value: 500m
      - op: replace
        path: /spec/template/spec/containers/0/resources/requests/memory
        value: 1Gi
```

Then deploy with `kubectl apply -k .`.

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

Next: [Operations & Commands](./operations.md) or [Remote Access & Ingress](./ingress.md).
