# Agent Entrypoint — `PyDataBlog/opencode-telegram`

Generic, self-hosted OpenCode V2 remote coding server controlled via Telegram on single-node Kubernetes (`k3s` / `microk8s` / `k3d`, `linux/amd64`).

## Repository Map

- `server/` — Multi-stage `debian:bookworm-slim` container for `opencode serve` (glibc `opencode`, `tini`, `lld`, Python `uv`/`ruff`, Go, Rust, Helm, `git`, `gh`) + `server/scripts/` (`gh-wrapper`, `git-credential-github-secret`, `opencode-healthcheck`).
- `bot/` — Bun + TypeScript (`grammY`, `@opencode/client`, `bun:sqlite`) compiled into a standalone binary on `gcr.io/distroless/cc-debian13:nonroot` (UID `65532`).
- `k8s/` — Kustomize base (`k8s/base/` including `config/` for `configMapGenerator`) for 2 separate single-replica Deployments (`opencode-server` + `telegram-bot`), `RWO` PVCs, `NetworkPolicy`, plus opt-in remote access overlays (`k8s/overlays/tailscale/`, `k8s/overlays/gateway/`, `k8s/overlays/local-nipio/`).
- `scripts/` — Operator/dev helpers (`scripts/dev-tailscale.sh` pinning `TAILSCALE_OPERATOR_VERSION`; `scripts/dev-gateway.sh` pinning `ENVOY_GATEWAY_VERSION`).
- `docs/` — Flat VitePress documentation site (`docs/package.json`) deployed to GitHub Pages via `.github/workflows/docs.yml`.
- `.github/workflows/` — `ci.yml`, `release.yml`, and `docs.yml`.
- `.opencode/agents/reviewer.md` — Read-only review subagent enforcing the invariants below.

## Non-Negotiable Architecture Invariants

### 1. OpenCode V2 API & Worktrees (`bot/src/`)
- Subscribe to `session.tool.input.started` to track `(sessionID, id) -> toolName` (`session.tool.called`/`success`/`failed` omit tool names).
- Permission replies send `{ decision: "once" | "always" | "reject", message? }` (not `reply`). Rejecting one permission rejects all pending permissions in that session—clear sibling buttons.
- Form cancellation uses `session.form.cancel` (`DELETE /api/session/{sessionID}/form/{formID}`), not `POST .../cancel`. Support all 6 `Form.Field` variants (`string`, `boolean`, `number`, `integer`, `multiselect`, `external`).
- Reconnect reconciliation uses session-scoped `permission.list({ sessionID })` and `session.form.list({ sessionID })` per active topic (location-scoped list endpoints miss worktree sessions).
- Copilot OAuth discovers `methodID` dynamically via `integration.get`, renders `url` + `instructions` (never assume `userCode`), and polls `integration.oauth.status` for `mode: "auto"`.
- Worktrees live on `pvc-workspaces` (`/workspaces/.worktrees/<repo>/<task>` via `"worktree": { "directory": "/workspaces/.worktrees" }`), never on `pvc-opencode-data`.
- Create flow: `location.get` -> `worktree.create` -> `session.create({ location: { directory: wt.directory } })`.
- Teardown flow (`/done`): `session.interrupt` (if active) -> archive/delete session & unbind topic -> `worktree.remove({ force: false })` -> confirm on `WorktreeError.data.forceRequired === true` before `force: true`.
- Pass `context: 3` on `session.diff`, `location` + `mode` on `vcs.diff`, and explicit `delivery: "steer" | "queue"` on `session.prompt`. Handle `404`/`409` idempotently.

### 2. Kubernetes, Containers & Storage (`server/`, `k8s/`)
- **Two Deployments, both `replicas: 1` and `strategy: Recreate`:** SQLite single-writer lock (`opencode-server` & `telegram-bot`) and Telegram single long-poller constraint. Base `k8s/base/` stays zero-ingress (`NetworkPolicy` isolates `:4096` to `telegram-bot`); opt-in `k8s/overlays/tailscale/` scopes `:4096` strictly to the `opencode/opencode-tailscale` Tailscale Operator proxy pod (never Funnel, preserving base `100.64.0.0/10` egress block); opt-in `k8s/overlays/gateway/` scopes `:4096` strictly to `opencode/opencode-gateway` Envoy proxy pods.
- **`telegram-bot` stays distroless:** Debian 13 Bun builder (`oven/bun:*-debian`) matched to `gcr.io/distroless/cc-debian13:nonroot` (UID `65532`), `readOnlyRootFilesystem: true`, `/tmp` `emptyDir`, `httpGet` probes on `:8080/healthz` & `/readyz`.
- **`opencode-server` stays multi-stage `debian:bookworm-slim` (glibc):** UID `10001`, `tini` PID 1, `lld`, `RUSTUP_HOME=/opt/rustup` + `/opt/cargo/bin` on `PATH` while runtime `CARGO_HOME=/cache/cargo` (avoids PVC shadowing), explicit `XDG_*` env vars pointing into `/data/opencode` and `/config`, `CARGO_BUILD_JOBS=4`, `UV_LINK_MODE=copy`, `git gc.auto 0`, disk-backed `/tmp` `emptyDir` (exec enabled).
- **PVC ownership:** `local-path` / `microk8s-hostpath` skip kubelet `fsGroup` chown; both Deployments keep an O(1) idempotent `initContainer` (`CHOWN`/`FOWNER` only) targeting `10001:10001` (`opencode-server`) and `65532:65532` (`telegram-bot`).
- **Secrets, probes & credentials:** Mount K8s Secrets with `defaultMode: 0440` (no trailing newline); probe `:4096/api/info` via `/usr/local/bin/opencode-healthcheck` (`curl -K -` reading `/run/secrets/opencode_password`, never password in argv); `git` uses credential helper and `gh` uses wrapper (no global `GH_TOKEN` env var); `automountServiceAccountToken: false`; GHCR images are public.

### 3. Telegram UX, Concurrency & Security (`bot/src/`, `k8s/base/config/`)
- **Rate limiting:** Never edit on a naive 1–2s timer. Use the centralized per-supergroup token bucket (`<= 16 req/min`) with P0 (approvals/finals/control) and P1 (droppable coalesced drafts at `max(4s, activeTopics * 4.5s)`) lanes. Never `await` Telegram calls inside `client.event.subscribe()`. Never retry stale P1 edits on `429`.
- **Forum Topics:** First middleware gates BOTH `ALLOWED_TELEGRAM_USER_ID` and `ALLOWED_TELEGRAM_CHAT_ID`. General topic (`message_thread_id === undefined`) is Control Plane only. Ignore topic service messages and topic-root `reply_to_message`.
- **Callbacks, jobs & formatting:** Keep `callback_data` strictly `< 64` bytes via SQLite-backed short IDs + atomic CAS (`UPDATE ... WHERE status = 'pending' RETURNING *`) + durable 15-min `expires_at` sweeper. Render Telegram `HTML` via AST (`marked`) with tag-aware 3800-char chunking and plain-text fallback. Long operations (`/clone`, `/task`, `/done`) run via bounded background queue with per-repo mutex.
- **Security:** Managed `k8s/base/config/etc-opencode.jsonc` (`:ro` at `/etc/opencode`) enforces `policies` (`plugin.use: * -> deny`, `mcp.use` allowlist `github` only, `provider.use` allowlist `github-copilot`, `tool.use: external_directory:* -> deny`; do NOT deny `experimental.server.pair`, which blocks all non-loopback pod traffic including `telegram-bot` and Envoy Gateway) and disables project-local JS formatters (`prettier`/`biome`/`oxfmt`). Global config configures remote GitHub MCP with `oauth: false` and `{file:/run/secrets/github_pat}`. Strict `owner/repo` regex on `/clone`; scrub token patterns before sending to Telegram.

### 4. Git, Pinning & CI/CD (`.github/`, `release-please-config.json`)
- **Conventional Commits:** `<type>: <summary>`, lowercase imperative, no trailing period, `<= 72` chars. Squash PR titles follow the same format (enforced on `main`).
- **Pinning:** Explicit version tags on Docker base images, K8s manifests, GitHub Actions, and Helm charts (never `:latest`); verify SHA256 on downloaded binaries; pin CRD schema catalog by commit SHA.
- **Workflows:** `release.yml` chains Release Please directly to GHCR Buildx publish (scoping `contents: write`/`pull-requests: write` to `release-please` only; reclaiming runner disk for `server` and using GHCR `:buildcache`); `docs.yml` scopes `pages: write`/`id-token: write` to `deploy` only; `ci.yml` validates rendered Kustomize outputs with `kubeconform -strict` + `trivy config` + `shellcheck`, aggregating all checks into required `ci-gate`.
- **Secrets:** Never commit `.env`, real secret manifests, TLS cert/key files, kubeconfigs, PATs, or `*.db*` files.

## Verification & Review

Run the verification commands in `docs/contributing.md` before opening a PR. Before merging significant changes, run the read-only `reviewer` subagent (`.opencode/agents/reviewer.md`).
