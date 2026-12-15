# Local `k3s` / `k3d` + `nip.io` Testing

`k8s/overlays/local-nipio/` lets you test the full Gateway API stack locally using `opencode.127.0.0.1.nip.io` (or `<NODE_IP>.nip.io`) with lighter dev resource requests and `externalTrafficPolicy: Cluster`.

> [!WARNING]
> Use `opencode.127.0.0.1.nip.io` strictly on loopback. Do **not** expose `<LAN_IP>.nip.io` on untrusted Wi-Fi networks or `<PUBLIC_IP>.nip.io` on the public internet.

## 1. Create a Local Cluster

**macOS / Docker (`k3d`):**

```bash
k3d cluster create opencode \
  --agents 0 \
  --k3s-arg "--disable=traefik@server:0" \
  -p "127.0.0.1:80:80@loadbalancer" \
  -p "127.0.0.1:443:443@loadbalancer"
```

**Linux VM (`k3s`):**

```bash
curl -sfL https://get.k3s.io | sh -s - --disable=traefik --disable=gateway-api-crd
```

If accessing a Linux VM from your laptop, override the hostname in `k8s/overlays/local-nipio/kustomization.yaml` from `opencode.127.0.0.1.nip.io` to `opencode.<VM_IP>.nip.io`.

## 2. Bootstrap Envoy Gateway, Local TLS & Overlay

Install [`mkcert`](https://github.com/FiloSottile/mkcert) and run `mkcert -install` once so both your browser (`https://` + `wss://` PTY) and the OpenCode CLI trust the local certificate cleanly.

Then run the helper script (single source of truth for the pinned Envoy Gateway version):

```bash
./scripts/dev-gateway.sh all
```

(If `mkcert` is not installed, `scripts/dev-gateway.sh` falls back to generating an `openssl` SAN certificate with `basicConstraints=critical,CA:FALSE` and loads it into `opencode-gateway-tls` without writing committed cert files.)

## 3. Run End-to-End Smoke Checks

```bash
OPENCODE_PASSWORD='<OPENCODE_PASSWORD>' ./scripts/dev-gateway.sh verify
```

This verifies:
1. `http://opencode.127.0.0.1.nip.io/api/info` returns `301` → HTTPS.
2. Unauthenticated `https://.../api/info` returns `401`.
3. Authenticated `https://.../api/info` returns `200`.
4. Authenticated `https://.../api/event` delivers an immediate `server.connected` SSE frame (confirming zero proxy buffering).

## 4. Connect with OpenCode CLI / Web UI

OpenCode V2 CLI runs on Bun and validates HTTPS against Bun's bundled root store, so pass the `mkcert` root CA via `NODE_EXTRA_CA_CERTS`:

```bash
NODE_EXTRA_CA_CERTS="$(mkcert -CAROOT)/rootCA.pem" \
  OPENCODE_PASSWORD='<OPENCODE_PASSWORD>' \
  opencode --server https://opencode.127.0.0.1.nip.io
```

## Fallback When DNS Rebinding Blocks `nip.io`

Some home routers (`dnsmasq`, Fritz!Box, pfSense/Unbound) and corporate DNS resolvers block public DNS answers resolving to `127.0.0.1` or RFC1918 addresses. If `nip.io` returns `NXDOMAIN`, patch the local hostname to **`opencode.localhost`** (RFC 6761 — resolves to `127.0.0.1` locally with zero external DNS) or add an `/etc/hosts` entry.
