# Copilot OAuth & Laptop Access

## Authenticate GitHub Copilot OAuth

You can authenticate from Telegram or directly from a shell:

- **Via Telegram:** Send `/login copilot` in the **General** topic. The bot returns the device verification URL and instructions, then polls until authentication completes.
- **Via `kubectl`:**
  ```bash
  kubectl -n opencode exec -it deploy/opencode-server -- opencode auth login github-copilot
  ```

OAuth credentials persist on the `opencode-data` PVC (`/data/opencode`).

## Optional Laptop Access (OpenCode Web / TUI)

With the default zero-ingress deployment, connect from your laptop over `kubectl port-forward`:

```bash
kubectl -n opencode port-forward svc/opencode-server 4096:4096
OPENCODE_PASSWORD='<OPENCODE_PASSWORD>' opencode --server http://127.0.0.1:4096
```

Next: [Telegram Commands](../operations/telegram-commands.md).
