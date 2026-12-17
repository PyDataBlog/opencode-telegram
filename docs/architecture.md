# Architecture & Security

## Topology & Storage

`opencode-telegram` runs two independent single-replica Kubernetes Deployments in the `opencode` namespace, both using `strategy: Recreate` to honor SQLite single-writer locks and Telegram's single long-poller constraint.

| Deployment | Base Image & UID | Purpose | Ports |
| :--- | :--- | :--- | :--- |
| `opencode-server` | Multi-stage `debian:bookworm-slim` (glibc), UID `10001`, `tini` PID 1 | Runs `opencode serve`, GitHub Copilot OAuth, remote GitHub MCP, and toolchains (Python `uv`/`ruff`, Go, Rust + `lld`, Helm, `git`, `gh`) | `ClusterIP :4096` |
| `telegram-bot` | `gcr.io/distroless/cc-debian13:nonroot`, UID `65532` | Standalone compiled Bun binary (`grammY`, `@opencode/client`, `bun:sqlite` WAL) | Pod-internal `:8080/healthz`, `/readyz` |

### Persistent Volumes (`ReadWriteOnce`)

- `opencode-data` (`30Gi`, `/data/opencode`) — OpenCode SQLite database, OAuth tokens, XDG state/share.
- `opencode-workspaces` (`100Gi`, `/workspaces`) — Cloned repositories and isolated Git worktrees (`/workspaces/.worktrees`).
- `opencode-toolchain-cache` (`40Gi`, `/cache`) — Shared Cargo, Go, `uv`, Helm, and XDG caches.
- `telegram-bot-state` (`2Gi`, `/data/bot`) — Bot SQLite WAL database mapping topics, sessions, and pending approvals.

Because `local-path` and `microk8s-hostpath` skip kubelet `fsGroup` recursive ownership changes, each Deployment runs an O(1) idempotent `initContainer` (`CHOWN` + `FOWNER` only) to align PVC root ownership (`10001:10001` and `65532:65532`).

## Worktrees & Sessions

Every coding task follows a 1-to-1 mapping: **1 Telegram Forum Topic = 1 Task = 1 OpenCode Session = 1 Git Worktree**.

1. **Create (`/task <repo> <slug> [branch]` in General):** Resolves `projectID` via `location.get`, creates a Git worktree under `/workspaces/.worktrees/<repo>/<task>` (on `opencode-workspaces`, never `opencode-data`), binds a new OpenCode session to that worktree, and opens a matching Forum Topic.
2. **Work (inside the task topic):** Prompts stream back through a centralized per-supergroup token bucket (`<= 16 req/min`) with P0 (approvals/finals/control) and coalesced P1 (drafts) lanes (see [Operations & Commands](./operations.md)).
3. **Teardown (`/done`):** Interrupts any active turn, archives the session (`archived: true`), removes the worktree with `force: false` (prompting inline before `force: true` if uncommitted changes exist), unbinds the topic from `bot.db`, and closes the Forum Topic.

## Security Boundaries

- **Zero exposed inbound ports by default:** `telegram-bot` connects outbound to `api.telegram.org` via long polling. `k8s/base/networkpolicy.yaml` isolates `opencode-server:4096` strictly to `telegram-bot`, sets `ingress: []` on `telegram-bot`, and blocks RFC1918, CGNAT/Tailscale (`100.64.0.0/10`), and cloud metadata (`169.254.0.0/16`) egress on both pods. Opt-in [`k8s/overlays/tailscale/`](./ingress.md) adds an ingress-only `NetworkPolicy` scoped strictly to the Tailscale proxy pod while keeping the `100.64.0.0/10` egress block intact so a compromised agent cannot pivot onto other tailnet devices.
- **Dual Telegram identity gate:** The bot's first middleware verifies both `ALLOWED_TELEGRAM_USER_ID` and `ALLOWED_TELEGRAM_CHAT_ID`.
- **Managed OpenCode policies (`k8s/base/config/etc-opencode.jsonc` + `AGENTS.md`, mounted `:ro` at `/etc/opencode` via `configMapGenerator`):**
  - Locks `update: "disable"`, `worktree.directory: "/workspaces/.worktrees"`, provider allowlist (`github-copilot`), and MCP allowlist (`github`).
  - Denies arbitrary repository plugins, `external_directory:*`, reads of `/run/secrets/*` and `/proc/*`, and `github_delete_repository:*`. *(Do **not** deny `experimental.server.pair`—it blocks all non-loopback pod traffic to `:4096`, breaking `telegram-bot` and ingress proxies.)*
  - Disables project-local JS formatters (`prettier`, `biome`, `oxfmt`) so cloned repos cannot execute untrusted `node_modules` binaries automatically.
  - Requires interactive Telegram confirmation (`ask`) for `git push`, `git remote *`, `rm -rf *`, and GitHub PR/file mutations.
- **Global OpenCode config (`k8s/base/config/global-opencode.jsonc`, mounted `:ro` at `/config/opencode`):** Sets the default model (`github-copilot/claude-sonnet-5.5`) and remote GitHub MCP (`oauth: false`, `{file:/run/secrets/github_pat}`, scoped toolsets).
- **Container & credential hygiene:** Non-root UIDs (`10001` / `65532`), `readOnlyRootFilesystem: true`, `allowPrivilegeEscalation: false`, `capabilities.drop: [ALL]`, `seccompProfile: RuntimeDefault`, `automountServiceAccountToken: false`, and `defaultMode: 0440` secret mounts. Probes run `/usr/local/bin/opencode-healthcheck` (`curl -K -` via stdin, never putting passwords in `argv`); `git` uses `/usr/local/bin/git-credential-github-secret` and `gh` uses `/usr/local/bin/gh` wrapper (no global `GH_TOKEN` env var).
- **Token scrubbing:** Outbound Telegram messages scrub common secret/token patterns before delivery.
