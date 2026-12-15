# Secrets & Deploy

> [!WARNING]
> Never commit real Kubernetes `Secret` manifests, `.env` files, or PATs. Always create secrets out-of-band with zero trailing newlines.

## 1. Create Namespace & Secrets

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
```

Use a **fine-grained GitHub PAT** scoped strictly to selected repositories with `Contents`, `Pull requests`, and `Issues` only (no `Workflows`, `Administration`, or repository deletion permissions).

## 2. Apply Kustomize Manifests

```bash
kubectl apply -k k8s/base
kubectl -n opencode rollout status deploy/opencode-server deploy/telegram-bot
```

Next: [Copilot OAuth & Laptop Access](./copilot-auth.md).
