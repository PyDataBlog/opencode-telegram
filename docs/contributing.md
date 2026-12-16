# Contributing & CI

## Local Verification

Run the full verification suite before opening a pull request:

```bash
# Bot typecheck, unit tests & managed JSONC config invariants
cd bot && bun install --frozen-lockfile && bun run typecheck && bun test && bun run scripts/validate-config.ts

# Kubernetes Kustomize targets & shell scripts (from repo root)
kubectl kustomize k8s/base >/dev/null
kubectl kustomize k8s/overlays/tailscale >/dev/null
kubectl kustomize k8s/overlays/gateway >/dev/null
kubectl kustomize k8s/overlays/local-nipio >/dev/null
shellcheck scripts/*.sh server/scripts/*

# Documentation site build & broken-link check
cd docs && npm ci && npm run build
```

For live local docs preview, run `cd docs && npm run dev`.

## CI, Releases & Docs Deployment

- **CI (`.github/workflows/ci.yml`):** Validates Conventional Commit PR titles, bot typecheck/tests/config invariants, Hadolint Dockerfiles, rendered Kustomize manifests (`kubeconform -strict` + `trivy config` + Gateway invariants + `shellcheck`), Gitleaks history scan, VitePress docs build, and path-filtered container smoke tests. All checks aggregate into the required **`ci-gate`** status check on `main` (squash-only merges).
- **Releases (`.github/workflows/release.yml`):** Release Please derives version bumps and `CHANGELOG.md` from Conventional Commits, chained to a matrix GHCR Buildx publish job with Trivy image scans and build provenance attestations.
- **GitHub Pages (`.github/workflows/docs.yml`):** Builds and deploys `docs/` on pushes to `main` touching `docs/**` with `pages: write` / `id-token: write` scoped strictly to `deploy`.
