# CI & Releases

## Continuous Integration (`.github/workflows/ci.yml`)

Every pull request and push to `main` runs:
- `pr-title` — Enforces Conventional Commit PR titles (`feat`, `fix`, `docs`, `ci`, `chore`, etc.)
- `bot-check` — Bun typecheck, unit tests, and `server/config/` JSONC validation
- `dockerfile-lint` — Hadolint on `bot/Dockerfile` and `server/Dockerfile`
- `k8s-validate` — Kustomize render, `kubeconform -strict`, and Trivy config scan
- `secret-scan` — Gitleaks full-history scan
- `docs-check` — Path-filtered VitePress build and broken-link verification
- `smoke-bot` / `smoke-server` — Path-filtered container builds and runtime smoke checks
- `ci-gate` — Required aggregate check enforced on `main` (squash-only merges)

## Releases (`.github/workflows/release.yml`) & Docs Deploy (`.github/workflows/docs.yml`)

- **Release Please** manages version bumps and `CHANGELOG.md` from Conventional Commits, chained directly to GHCR Buildx image publishing with Trivy image scans and build provenance attestations.
- **GitHub Pages** builds and deploys `docs/` automatically on pushes to `main` touching `docs/**` via least-privilege `actions/deploy-pages`.
