# Ingress & Gateway API

By default, `kubectl apply -k k8s/base` exposes **zero inbound ports**. If you also want direct browser Web UI or remote CLI (`opencode --server https://...`) access without `kubectl port-forward`, use the opt-in **Kubernetes Gateway API v1** overlays backed by **Envoy Gateway**:

- `k8s/overlays/gateway/` — Production / BYO-domain overlay (TLS 1.3 termination, HTTP → HTTPS `301`, default-deny private/Tailscale IP allowlist, scoped `NetworkPolicy`).
- `k8s/overlays/local-nipio/` — Local `k3s` / `k3d` + `nip.io` testing overlay (`externalTrafficPolicy: Cluster`, lighter dev resource requests, HSTS omitted).

`telegram-bot` stays on outbound long polling and is **never** exposed through the Gateway.

## Security Trade-Offs & Threat Model

> [!WARNING]
> Never expose HTTP Basic Auth (`OPENCODE_PASSWORD`) raw to `0.0.0.0/0` on the public internet.

- **Telegram approval bypass:** Interactive `ask` approvals (`git push`, `rm -rf *`, GitHub PR/file mutations) can be approved directly by any authenticated client on `:4096`, and sessions created outside Telegram are not mapped to a Forum Topic.
- **Blast radius:** Compromising `OPENCODE_PASSWORD` grants `/bin/bash` as UID `10001` with access to `/run/secrets/github_pat`, Copilot OAuth tokens, and cloned workspaces.
- **Concurrent Web UI + Telegram:** OpenCode V2's `/api/event` uses an independent bounded queue per subscriber, so a slow browser tab will not stall `telegram-bot`. Because `opencode-server` is `replicas: 1`, use distinct sessions and Git worktrees when working from the Web UI/TUI alongside active Telegram topics.

### Included Envoy Policies (`k8s/overlays/gateway/policies.yaml`)

| Policy | Setting | Purpose |
| :--- | :--- | :--- |
| `ClientTrafficPolicy` | `tls.minVersion: "1.3"`, `requestReceivedTimeout: 15s`, `connectionLimit.value: 100` | Enforces modern TLS and bounds Slowloris/connections without overriding SSE idle timeouts |
| `SecurityPolicy` | `authorization.defaultAction: Deny`, `clientCIDRs` (loopback, RFC1918, Tailscale `100.64.0.0/10`) | Prevents accidental public exposure of static Basic Auth |

For internet exposure, front the Gateway with Tailscale/WireGuard, Cloudflare Access, or Envoy `SecurityPolicy` (`oidc` / `extAuth`), and optionally add an Envoy `BackendTrafficPolicy` for per-IP rate limiting + circuit breaking. When behind an upstream LB/CDN, configure `ClientTrafficPolicy.spec.clientIPDetection` so `X-Forwarded-For` cannot be spoofed.

## Envoy Gateway Setup

Unlike the zero-ingress default (`--disable servicelb`), Envoy Gateway's managed `LoadBalancer` Service requires a LoadBalancer provider (`servicelb` on `k3s`). On **k3s v1.37+**, disable both `traefik` and `gateway-api-crd` so the bundled Gateway API CRDs do not conflict with Envoy Gateway's Helm chart:

```bash
curl -sfL https://get.k3s.io | sh -s - --disable=traefik --disable=gateway-api-crd
```

Install Envoy Gateway using the pinned version in `scripts/dev-gateway.sh` (`ENVOY_GATEWAY_VERSION`):

```bash
./scripts/dev-gateway.sh install-gateway
```

Create the TLS Secret `opencode-gateway-tls` (`type: kubernetes.io/tls`) in namespace `opencode` (manually or via `cert-manager`), patch `Gateway/opencode-gateway`'s listener hostnames in your site overlay (`HTTPRoute`s inherit the hostname automatically), and apply:

```bash
kubectl apply -k k8s/overlays/gateway
kubectl -n opencode wait --for=condition=Programmed gateway/opencode-gateway --timeout=120s
```

`k8s/overlays/gateway/networkpolicy-gateway.yaml` opens TCP `:4096` **strictly** to Envoy proxy pods in `envoy-gateway-system` matching `opencode/opencode-gateway` owning-gateway labels, leaving base egress rules untouched.

## Local `k3s` / `k3d` + `nip.io` Testing

> [!WARNING]
> Use `opencode.127.0.0.1.nip.io` strictly on loopback. Do **not** expose `<LAN_IP>.nip.io` on untrusted networks or `<PUBLIC_IP>.nip.io` on the internet.

**1. Create a local cluster (`k3d` on macOS/Docker, or `k3s` on Linux VM):**

```bash
k3d cluster create opencode \
  --agents 0 \
  --k3s-arg "--disable=traefik@server:0" \
  -p "127.0.0.1:80:80@loadbalancer" \
  -p "127.0.0.1:443:443@loadbalancer"
```

**2. Bootstrap Envoy Gateway, local TLS (`mkcert` preferred, `openssl` fallback) & overlay:**

Install [`mkcert`](https://github.com/FiloSottile/mkcert) and run `mkcert -install` once so both browsers (`https://` + `wss://` PTY) and the OpenCode CLI trust the local certificate cleanly, then run:

```bash
./scripts/dev-gateway.sh all
OPENCODE_PASSWORD='<OPENCODE_PASSWORD>' ./scripts/dev-gateway.sh verify
```

**3. Connect with OpenCode CLI:**

Because Bun validates HTTPS against its bundled root store, pass the `mkcert` CA via `NODE_EXTRA_CA_CERTS`:

```bash
NODE_EXTRA_CA_CERTS="$(mkcert -CAROOT)/rootCA.pem" \
  OPENCODE_PASSWORD='<OPENCODE_PASSWORD>' \
  opencode --server https://opencode.127.0.0.1.nip.io
```

If your router/ISP blocks DNS rebinding for `nip.io`, override `GATEWAY_HOST=opencode.localhost` (RFC 6761) and patch the hostname in `k8s/overlays/local-nipio/kustomization.yaml`.

## SSE & WebSocket Streaming Guardrails

`k8s/overlays/gateway/httproute.yaml` sets `timeouts.request: "0s"` on `opencode-https`, disabling Envoy's 15s default route timeout and 5m default `stream_idle_timeout`. Do **not** break these 5 invariants:

1. **Do not set `ClientTrafficPolicy.spec.timeout.http.streamIdleTimeout`:** It overrides `HTTPRoute` `request: "0s"` idle protection and will kill idle PTY WebSockets.
2. **Do not enable `BackendTrafficPolicy.spec.requestBuffer` or response compression:** Request buffering breaks WebSocket upgrades, and compression batches SSE chunks.
3. **Do not rewrite the `Host` header:** OpenCode V2 PTY WebSockets validate `new URL(Origin).host === Host`.
4. **Keep `appProtocol: http` on `Service/opencode-server` port `4096`:** Keeps Envoy on HTTP/1.1 upstream for clean WebSocket upgrades while serving HTTP/2 downstream.
5. **Same-origin CORS:** OpenCode V2 permits same-host origins and `https://*.opencode.ai` by default; only pass `--cors <origin>` if connecting from a third-party web origin.

## Already Running Cilium?

If your cluster already runs **Cilium Gateway API**, swap `gatewayClassName: cilium` on `Gateway/opencode-gateway`, reuse `httproute.yaml`, and replace `networkpolicy-gateway.yaml` with a `CiliumNetworkPolicy` permitting `fromEntities: [ingress]` (plus optional FQDN egress rules restricting `telegram-bot` strictly to `api.telegram.org`).
