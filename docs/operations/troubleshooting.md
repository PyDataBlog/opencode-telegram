# Troubleshooting

## `SIGILL` on Startup
The `opencode` and Bun binaries on `linux/amd64` require CPU `avx`/`avx2`. Verify host CPU flags with `grep -owE 'avx|avx2' /proc/cpuinfo`.

## Permission Denied on PVC Mounts
Both Deployments run an `initContainer` (`fix-pvc-perms`) to chown `local-path` PVCs to `10001:10001` (`opencode-server`) and `65532:65532` (`telegram-bot`). Check init container logs:

```bash
kubectl -n opencode logs deploy/opencode-server -c fix-pvc-perms
kubectl -n opencode logs deploy/telegram-bot -c fix-pvc-perms
```

## Bot Ignores Messages in Topics
- Confirm `@BotFather` `/setprivacy` is set to **Disable**.
- Confirm the bot is a Supergroup Administrator with **Manage Topics** enabled.
- Confirm your own **Remain Anonymous** admin toggle is **OFF** and `allowed_telegram_user_id` / `allowed_telegram_chat_id` have no trailing newlines.

## Copilot OAuth Expired
Run `/login copilot` in the General topic or `kubectl -n opencode exec -it deploy/opencode-server -- opencode auth login github-copilot`.
