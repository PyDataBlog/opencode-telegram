# Local Development

## Bot Typecheck, Tests & Config Validation

```bash
cd bot
bun install --frozen-lockfile
bun run typecheck
bun test
bun run scripts/validate-config.ts
```

## Kubernetes Manifest Validation

```bash
kubectl kustomize k8s/base >/dev/null
kubectl kustomize k8s/overlays/gateway >/dev/null
kubectl kustomize k8s/overlays/local-nipio >/dev/null
shellcheck scripts/*.sh
```

## Documentation Dev Server

```bash
cd docs
npm ci
npm run dev
```

To verify the production docs build and dead-link check locally:

```bash
cd docs && npm run build
```
