# Ingress & Gateway API Overview

By default, `kubectl apply -k k8s/base` exposes **zero inbound ports**: `telegram-bot` uses outbound Telegram long polling and `NetworkPolicy` isolates `opencode-server:4096` strictly to `telegram-bot`.

If you also want direct browser Web UI or remote CLI (`opencode --server https://...`) access without running `kubectl port-forward`, `opencode-telegram` provides opt-in **Kubernetes Gateway API (`gateway.networking.k8s.io/v1`)** overlays backed by **Envoy Gateway**:

- `k8s/overlays/gateway/` — Production / BYO-domain overlay with TLS termination, HTTP → HTTPS redirect, rate limiting, circuit breaking, and default-deny IP allowlisting.
- `k8s/overlays/local-nipio/` — Local `k3s` / `k3d` + `nip.io` development overlay with lighter dev resource requests and `externalTrafficPolicy: Cluster`.

`telegram-bot` stays on outbound long polling and is **never** exposed through the Gateway.

## Security Trade-Offs & Threat Model

> [!WARNING]
> Exposing `opencode-server:4096` via a Gateway changes the trust boundary. Never expose HTTP Basic Auth (`OPENCODE_PASSWORD`) raw to `0.0.0.0/0` on the public internet.

1. **Telegram approval bypass:** Interactive `ask` approvals in `/etc/opencode/opencode.jsonc` (`git push`, `rm -rf *`, GitHub PR/file mutations) can be approved directly by any authenticated client on `:4096`, and sessions created outside Telegram are not mapped to a Forum Topic.
2. **Blast radius of `OPENCODE_PASSWORD`:** Compromising the password grants `/bin/bash` execution as UID `10001` with access to `/run/secrets/github_pat`, Copilot OAuth tokens, and cloned workspaces.
3. **Defense-in-depth built into `k8s/overlays/gateway/`:**
   - `SecurityPolicy` defaults to `Deny` and allows only private/loopback/Tailscale CIDRs (`127.0.0.0/8`, `10.0.0.0/8`, `100.64.0.0/10`, `172.16.0.0/12`, `192.168.0.0/16`). For internet access, front the Gateway with Tailscale/WireGuard, Cloudflare Access, or Envoy `SecurityPolicy` OIDC / `extAuth`.
   - `BackendTrafficPolicy` enforces per-IP local rate limiting (`120 req/min`) and circuit breakers (`maxConnections: 64`) so external traffic cannot brute-force Basic Auth or starve `telegram-bot`.
   - `ClientTrafficPolicy` enforces TLS 1.3 and `requestReceivedTimeout: 15s` against Slowloris attacks.

## Concurrent Web UI / TUI + Telegram Usage

- OpenCode V2's `/api/event` stream uses an independent bounded queue per subscriber, so a slow browser tab will not stall `telegram-bot`.
- Because `opencode-server` is `replicas: 1` (SQLite single-writer), use distinct sessions and Git worktrees when working from the Web UI/TUI alongside active Telegram Forum Topics.

## Already Running Cilium?

Envoy Gateway is the default because it installs cleanly on any existing CNI without reinstalling `k3s`. If your cluster already runs **Cilium Gateway API**, you can swap `gatewayClassName: cilium` on `Gateway/opencode-gateway`, reuse `httproute.yaml`, and replace `networkpolicy-gateway.yaml` with a `CiliumNetworkPolicy` permitting `fromEntities: [ingress]` (plus optional FQDN egress rules restricting `telegram-bot` strictly to `api.telegram.org`).
