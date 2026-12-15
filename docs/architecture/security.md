# Security Boundaries

`opencode-telegram` is designed around defense-in-depth for an AI coding server with shell and Git access:

- **Zero exposed inbound ports by default:** `telegram-bot` connects outbound to `api.telegram.org` via long polling. `k8s/networkpolicy.yaml` isolates `opencode-server:4096` strictly to `telegram-bot`, sets `ingress: []` on `telegram-bot`, and blocks RFC1918 and cloud metadata (`169.254.0.0/16`) egress.
- **Dual Telegram identity gate:** The bot's first middleware verifies both `ALLOWED_TELEGRAM_USER_ID` and `ALLOWED_TELEGRAM_CHAT_ID`.
- **Managed OpenCode policies (`/etc/opencode/opencode.jsonc`, read-only):**
  - Restricts model providers to `github-copilot` and MCP servers to `github` (with `oauth: false` and `{file:/run/secrets/github_pat}`).
  - Denies arbitrary repository plugins, `external_directory:*`, reads of `/run/secrets/*` and `/proc/*`, and `github_delete_repository:*`.
  - Disables project-local JS formatters (`prettier`, `biome`, `oxfmt`) so cloned repos cannot execute untrusted `node_modules` binaries automatically.
  - Requires interactive Telegram confirmation (`ask`) for `git push`, `git remote *`, `rm -rf *`, and GitHub PR/file mutations.
- **Container hardening:** Non-root UIDs (`10001` / `65532`), `readOnlyRootFilesystem: true`, `allowPrivilegeEscalation: false`, `capabilities.drop: [ALL]`, `seccompProfile: RuntimeDefault`, `automountServiceAccountToken: false`, and `defaultMode: 0440` secret mounts.
- **Token scrubbing:** Outbound Telegram messages scrub common secret/token patterns before delivery.
