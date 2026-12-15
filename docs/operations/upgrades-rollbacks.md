# Upgrades & Rollbacks

## Updating Deployed Image Tags

Release Please tags releases and publishes multi-stage images to GHCR (`ghcr.io/pydatablog/opencode-telegram-server` and `ghcr.io/pydatablog/opencode-telegram-bot`).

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

## Rollback

```bash
kubectl -n opencode rollout undo deploy/telegram-bot
kubectl -n opencode rollout undo deploy/opencode-server
```
