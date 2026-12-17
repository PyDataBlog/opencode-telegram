# Remote Access & Ingress

By default, `kubectl apply -k k8s/base` exposes **zero inbound ports**. If you also want direct browser Web UI or remote CLI (`opencode --server https://...`) access without `kubectl port-forward`, pick an opt-in overlay:

| Overlay | Best For | Inbound Ports | TLS Certificates |
| :--- | :--- | :--- | :--- |
| `k8s/base/` *(default)* | Telegram-only + occasional `kubectl port-forward` | None | None |
| **`k8s/overlays/tailscale/` *(recommended)*** | Private remote VPS access from phone & laptop over your tailnet | **None** (outbound WireGuard/DERP) | **Automatic Let's Encrypt** (`*.ts.net`) |
| `k8s/overlays/gateway/` | Custom BYO domain with Envoy Gateway API v1 & HTTP security headers | `:80` / `:443` (private/Tailscale CIDRs) | `cert-manager` (DNS-01) or manual Secret |
| `k8s/overlays/local-nipio/` | Local `k3d` / `k3s` testing on `opencode.127.0.0.1.nip.io` | Loopback `127.0.0.1:80/443` | `mkcert` or self-signed `openssl` |

`telegram-bot` stays on outbound long polling and is **never** exposed through any overlay.

## Security Trade-Offs & Threat Model

> [!WARNING]
> Never expose HTTP Basic Auth (`OPENCODE_PASSWORD`) raw to `0.0.0.0/0` on the public internet—never enable Tailscale Funnel (`tailscale.com/funnel: "true"`) or open Envoy `clientCIDRs` to `0.0.0.0/0`.

- **Telegram approval bypass:** Interactive `ask` approvals (`git push`, `rm -rf *`, GitHub PR/file mutations) can be approved directly by any authenticated client on `:4096`, and sessions created outside Telegram are not mapped to a Forum Topic.
- **Blast radius:** Compromising `OPENCODE_PASSWORD` grants `/bin/bash` as UID `10001` with access to `/run/secrets/github_pat`, Copilot OAuth tokens, and cloned workspaces.
- **Concurrent Web UI + Telegram:** OpenCode V2's `/api/event` uses an independent bounded queue per subscriber, so a slow browser tab will not stall `telegram-bot`. Because `opencode-server` is `replicas: 1`, use distinct sessions and Git worktrees when working from the Web UI/TUI alongside active Telegram topics.

## Tailscale Kubernetes Operator (Recommended)

`k8s/overlays/tailscale/` uses a standard `networking.k8s.io/v1` `Ingress` (`ingressClassName: tailscale`) paired with an additive `NetworkPolicy` scoped strictly to the Tailscale proxy pod (`tailscale` namespace, `opencode/opencode-tailscale` labels). It requires **no `servicelb`**, **no public firewall ports**, and **no custom CRDs**—the standalone L7 proxy runs in unprivileged userspace and persists both its Tailscale node identity and Let's Encrypt certificate inside a Kubernetes Secret.

### 1. One-Time Tailscale Admin Prerequisites

1. In the Tailscale Admin Console (**DNS**), enable **MagicDNS** and **HTTPS Certificates**.
2. In your **Access Controls** policy (HuJSON), own `tag:opencode` via `tag:k8s-operator` and restrict `:443` to your user identity (narrow or replace any default allow-all rule, and **never** add `tag:opencode` to a `funnel` `nodeAttrs` entry):
   ```jsonc
   {
     "tagOwners": {
       "tag:k8s-operator": ["autogroup:admin"],
       "tag:opencode": ["tag:k8s-operator"]
     },
     "grants": [
       { "src": ["you@example.com"], "dst": ["tag:opencode"], "ip": ["tcp:443"] }
     ]
   }
   ```
3. Under **Settings → Trust credentials**, create an **OAuth client** tagged `tag:k8s-operator` with **`Devices > Core: Write`** and **`Keys > Auth Keys: Write`**.

### 2. Install Operator, Apply Overlay & Verify

Ensure `opencode-server-secrets` and `telegram-bot-secrets` already exist in namespace `opencode` (see [Getting Started](./getting-started.md)), then use `scripts/dev-tailscale.sh` (single source of truth for the pinned `TAILSCALE_OPERATOR_VERSION` Helm chart; pipes OAuth credentials via stdin so they never appear in `ps`):

```bash
export TAILSCALE_OAUTH_CLIENT_ID='<OAUTH_CLIENT_ID>'
export TAILSCALE_OAUTH_CLIENT_SECRET='<OAUTH_CLIENT_SECRET>'

./scripts/dev-tailscale.sh all
OPENCODE_PASSWORD='<OPENCODE_PASSWORD>' ./scripts/dev-tailscale.sh verify
```

> [!NOTE]
> Tailscale provisions the Let's Encrypt certificate lazily on the **first** HTTPS hit (~15–60s); `dev-tailscale.sh verify` retries automatically until ready. Subsequent proxy pod restarts reuse the persisted certificate without consuming Let's Encrypt quota—avoid repeatedly deleting and recreating the `Ingress` resource (Let's Encrypt allows 5 duplicate certs/week per hostname).

### 3. Connect from Phone, Browser & CLI

- **Browser Web UI:** Open `https://opencode.<your-tailnet>.ts.net` while connected to Tailscale (valid Let's Encrypt TLS—no custom CA needed; HTTP Basic Auth username `opencode`, password `OPENCODE_PASSWORD`).
- **OpenCode CLI / TUI:**
  ```bash
  OPENCODE_PASSWORD='<OPENCODE_PASSWORD>' opencode --server https://opencode.<your-tailnet>.ts.net
  ```
- **Custom hostname via remote Kustomize base:** Patch `/spec/tls/0/hosts/0` on `Ingress/opencode-tailscale` (the `NetworkPolicy` matches the `Ingress` resource name, so renaming the MagicDNS host never breaks it).
- **Trade-off vs. Envoy Gateway:** Tailscale Serve forwards SSE (`/api/event`) and WebSocket PTYs cleanly (preserving `Host`/`Origin` with no idle cutoffs; manual `curl` WS probes need `--http1.1`), but does not inject custom HTTP security headers (`X-Frame-Options`, `CSP`, `HSTS`) or per-IP connection limits. For local `k3d` tests behind corporate SSL-inspection proxies (e.g., Zscaler), outbound ACME/Tailscale calls may require bypassing SSL inspection or testing from a non-inspected VPS.

### 4. Local `k3d` Testing (Including macOS Apple Silicon)

- **Apple Silicon (`arm64`):** Published images are `linux/amd64`; run `k3d` on **OrbStack** (or Docker Desktop with Rosetta 2 x86_64 emulation) with at least 6–8 GiB RAM allocated (since `k8s/overlays/tailscale/` inherits `k8s/base/`'s `2 CPU / 4Gi` requests, or patch requests down in a local overlay).
- **Zero-port cluster creation:**
  ```bash
  k3d cluster create opencode \
    --agents 0 \
    --k3s-arg "--disable=traefik@server:0" \
    --k3s-arg "--disable=servicelb@server:0"
  ```
- **Verify `NetworkPolicy` isolation:** Confirm both that an arbitrary pod in `default` cannot reach `opencode-server:4096` and that `opencode-server` cannot pivot onto tailnet peers (`100.64.0.0/10`):
  ```bash
  kubectl run netpol-test --rm -it --image=busybox:1.37-musl --restart=Never -- \
    wget -T 3 -qO- http://opencode-server.opencode.svc.cluster.local:4096/api/info
  ```
- **Clean teardown:** Delete the `Ingress` first so the operator deregisters the node before destroying the cluster (`kubectl -n opencode delete ingress opencode-tailscale`, wait for the proxy pod to exit, then `k3d cluster delete opencode`). If any orphaned `opencode` machine remains, remove it in **Tailscale Admin → Machines**.

## Envoy Gateway API (BYO Domain)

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

Ensure `opencode-server-secrets` and `telegram-bot-secrets` exist in namespace `opencode` (see [Getting Started](./getting-started.md)). Install [`mkcert`](https://github.com/FiloSottile/mkcert) and run `mkcert -install` once so both browsers (`https://` + `wss://` PTY) and the OpenCode CLI trust the local certificate cleanly, then run:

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
