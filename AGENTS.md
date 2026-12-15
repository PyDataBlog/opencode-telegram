# Agent Entrypoint — `PyDataBlog/opencode-telegram`

Generic, self-hosted OpenCode V2 remote coding server controlled via Telegram on single-node Kubernetes (`k3s` / `microk8s` / `k3d`, `linux/amd64`).

## Repository Map

- `server/` — Multi-stage `debian:bookworm-slim` container for `opencode serve` (glibc `opencode`, `tini`, `lld`, Python `uv`/`ruff`, Go, Rust, Helm, `git`, `gh`) + managed & global OpenCode V2 configs (`server/config/`).
- `bot/` — Bun + TypeScript (`grammY`, `@opencode/client`, `bun:sqlite`) compiled into a standalone binary on `gcr.io/distroless/cc-debian13:nonroot` (UID `65532`).
- `k8s/` — Kustomize base (`k8s/base/`) for 2 separate single-replica Deployments (`opencode-server` + `telegram-bot`), `RWO` PVCs, `NetworkPolicy`, ConfigMaps, and `secrets.example.yaml`, plus opt-in Gateway API overlays (`k8s/overlays/gateway/`, `k8s/overlays/local-nipio/`).
- `scripts/` — Local developer helpers (e.g. `scripts/dev-gateway.sh` for Envoy Gateway + `nip.io` bootstrap/smoke tests).
- `docs/` — VitePress documentation site (`docs/package.json`) deployed to GitHub Pages via `.github/workflows/docs.yml`.
- `.github/workflows/` — `ci.yml` (lint, typecheck, test, K8s validation, secret scan, docs build, image smoke tests, `ci-gate`), `release.yml` (Release Please chained directly to GHCR Buildx publish), and `docs.yml` (GitHub Pages deploy).
- `.opencode/agents/` — 4 read-only review subagents encoding this project's domain invariants.

## Non-Negotiable Architecture Invariants

### 1. OpenCode V2 API & Worktrees (`bot/src/`)
- Subscribe to `session.tool.input.started` to track `(sessionID, id) -> toolName` (`session.tool.called`/`success`/`failed` omit tool names).
- Permission replies send `{ decision: "once" | "always" | "reject", message? }` (not `reply`). Rejecting one permission rejects all pending permissions in that session—clear sibling buttons.
- Form cancellation uses `session.form.cancel` (`DELETE /api/session/{sessionID}/form/{formID}`), not `POST .../cancel`. Support all 6 `Form.Field` variants (`string`, `boolean`, `number`, `integer`, `multiselect`, `external`).
- Reconnect reconciliation uses session-scoped `permission.list({ sessionID })` and `session.form.list({ sessionID })` per active topic (location-scoped list endpoints miss worktree sessions).
- Worktrees live on `pvc-workspaces` (`/workspaces/.worktrees/<repo>/<task>` via `"worktree": { "directory": "/workspaces/.worktrees" }`), never on `pvc-opencode-data`.
- Create flow: `location.get` -> `worktree.create` -> `session.create({ location: { directory: wt.directory } })`.
- Teardown flow (`/done`): `session.interrupt` (if active) -> archive/delete session & unbind topic -> `worktree.remove({ force: false })` -> confirm on `WorktreeError.data.forceRequired === true` before `force: true`.
- Pass `context: 3` on `session.diff` and `location` + `mode` on `vcs.diff`. Explicitly pass `delivery: "steer" | "queue"` on `session.prompt`.

### 2. Kubernetes, Containers & Storage (`server/`, `k8s/`)
- **Two Deployments, both `replicas: 1` and `strategy: Recreate`:** SQLite single-writer lock (`opencode-server` & `telegram-bot`) and Telegram single long-poller constraint.
- **`telegram-bot` stays distroless:** Debian 13 Bun builder (`oven/bun:*-debian`) matched to `gcr.io/distroless/cc-debian13:nonroot` (UID `65532`), `readOnlyRootFilesystem: true`, `/tmp` `emptyDir`, `httpGet` probes on `:8080/healthz` & `/readyz`.
- **`opencode-server` stays multi-stage `debian:bookworm-slim` (glibc):** UID `10001`, `tini` PID 1, `lld`, `RUSTUP_HOME=/opt/rustup` + `/opt/cargo/bin` on `PATH` while runtime `CARGO_HOME=/cache/cargo` (avoids PVC shadowing), per-worktree `CARGO_TARGET_DIR`, `CARGO_BUILD_JOBS=4`, `UV_LINK_MODE=copy`, `git gc.auto 0`, disk-backed `/tmp` `emptyDir` (exec enabled).
- **PVC ownership:** `local-path` / `microk8s-hostpath` skip kubelet `fsGroup` chown; both Deployments keep a root-mismatch `initContainer` (`CHOWN`/`FOWNER` only) targeting `10001:10001` (`opencode-server`) and `65532:65532` (`telegram-bot`).
- **Secrets & probes:** Mount K8s Secrets with `defaultMode: 0440` (no trailing newline); probe `:4096/api/info` via `curl -K -` reading `/run/secrets/opencode_password` (never `opencode api`, never password in argv); `automountServiceAccountToken: false`; GHCR images are public (no mandatory `imagePullSecrets`).

### 3. Telegram UX, Concurrency & Security (`bot/src/`, `server/config/`)
- **Rate limiting:** Never edit on a naive 1–2s timer. Use the centralized per-supergroup token bucket (`<= 16 req/min`) with P0 (approvals/finals/control) and P1 (droppable coalesced drafts at `max(4s, activeTopics * 4.5s)`) lanes. Never `await` Telegram calls inside `client.event.subscribe()`.
- **Forum Topics:** First middleware gates BOTH `ALLOWED_TELEGRAM_USER_ID` and `ALLOWED_TELEGRAM_CHAT_ID`. General topic (`message_thread_id === undefined`) is Control Plane only. Ignore topic service messages and topic-root `reply_to_message`.
- **Callbacks & formatting:** Keep `callback_data` strictly `< 64` bytes via SQLite-backed short IDs + atomic CAS (`UPDATE ... WHERE status = 'pending' RETURNING *`) + durable 15-min `expires_at` sweeper. Render Telegram `HTML` via AST (`marked`) with tag-aware 3800-char chunking and plain-text fallback.
- **Security:** Managed `/etc/opencode/opencode.jsonc` (`:ro`) enforces `policies` (`plugin.use: * -> deny`, `mcp.use` allowlist `github` only, `provider.use` allowlist `github-copilot`, `tool.use: external_directory:* -> deny`, `experimental.server.pair: * -> deny`). Global config configures remote GitHub MCP with `oauth: false` and `{file:/run/secrets/github_pat}`. Strict `owner/repo` regex on `/clone`; scrub token patterns before sending to Telegram.

### 4. Git, Pinning & CI/CD (`.github/`, `release-please-config.json`)
- **Conventional Commits:** `<type>: <summary>`, lowercase imperative, no trailing period, `<= 72` chars. Squash PR titles follow the same format (Release Please derives versions & changelogs from them).
- **Pinning:** Use explicit version tags on Docker base images, K8s manifests, and GitHub Actions (never `:latest`) so Dependabot can keep them updated weekly.
- **Release Please:** Chained inside `.github/workflows/release.yml` (`needs.release-please.outputs.release_created == 'true'` -> GHCR publish) so `GITHUB_TOKEN` works without an extra PAT. Scope `contents: write` / `pull-requests: write` to the `release-please` job only.
- **Secrets:** Never commit `.env`, real `secrets.yaml`, kubeconfigs, PATs, or `*.db` files—commit `*.example` templates only.

## Review Subagents (`.opencode/agents/`)

Before merging changes touching these domains, run the matching read-only reviewer subagent:
- `api-contract-reviewer` — changes to OpenCode client calls, SSE events, OAuth, permissions/forms, or worktrees.
- `k8s-container-reviewer` — changes to `server/Dockerfile`, `bot/Dockerfile`, `k8s/`, PVCs, probes, or runtime toolchains.
- `telegram-security-reviewer` — changes to `bot/src/`, rate limiting, Forum Topic routing, HTML formatting, or `server/config/`.
- `cicd-workflow-reviewer` — changes to `.github/workflows/`, `.github/dependabot.yml`, Release Please, or pinning policies.

## Local Verification Commands

```bash
cd bot && bun run typecheck && bun test
bun run bot/scripts/validate-config.ts
kubectl kustomize k8s/base >/dev/null
kubectl kustomize k8s/overlays/gateway >/dev/null
kubectl kustomize k8s/overlays/local-nipio >/dev/null
cd docs && npm ci && npm run build
```
