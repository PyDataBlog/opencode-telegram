# Envoy Gateway Setup

`k8s/overlays/gateway/` uses standard **Gateway API v1** (`GatewayClass`, `Gateway`, `HTTPRoute`) plus **Envoy Gateway `v1alpha1`** policies (`ClientTrafficPolicy`, `BackendTrafficPolicy`, `SecurityPolicy`).

## 1. k3s Cluster Prerequisites

Unlike the zero-ingress default (`--disable traefik --disable servicelb`), Envoy Gateway's managed `LoadBalancer` Service requires a LoadBalancer provider (`servicelb` on `k3s`, or MetalLB/cloud LB).

On **k3s v1.37+**, also disable the bundled `gateway-api-crd` chart so it does not conflict with Envoy Gateway's Helm CRDs:

```bash
curl -sfL https://get.k3s.io | sh -s - --disable=traefik --disable=gateway-api-crd
```

On **k3s v1.33–v1.36** (fresh cluster):

```bash
curl -sfL https://get.k3s.io | sh -s - --disable=traefik
```

## 2. Install Envoy Gateway (Pinned Version)

```bash
helm upgrade --install eg oci://docker.io/envoyproxy/gateway-helm \
  --version v1.10.1 \
  --namespace envoy-gateway-system \
  --create-namespace \
  --wait \
  --timeout 5m
```

## 3. Customize Hostname, TLS & NetworkPolicy

Create a small site overlay referencing `k8s/overlays/gateway` (or patch the hostname directly), create the `opencode-gateway-tls` Secret in namespace `opencode`, and apply:

```bash
kubectl apply -k k8s/overlays/gateway
kubectl -n opencode wait --for=condition=Programmed gateway/opencode-gateway --timeout=120s
```

### Scoped `NetworkPolicy`

`k8s/overlays/gateway/networkpolicy-gateway.yaml` adds an ingress-only rule opening TCP `:4096` **strictly** to Envoy proxy pods in `envoy-gateway-system` matching:

- `app.kubernetes.io/component: proxy`
- `app.kubernetes.io/managed-by: envoy-gateway`
- `app.kubernetes.io/name: envoy`
- `gateway.envoyproxy.io/owning-gateway-namespace: opencode`
- `gateway.envoyproxy.io/owning-gateway-name: opencode-gateway`

Base `opencode-server-netpol` egress restrictions (blocking RFC1918, `100.64.0.0/10`, and `169.254.0.0/16`) remain untouched.

> [!NOTE]
> If you run Envoy Gateway in **Gateway Namespace Mode** (`deploy.type: GatewayNamespace`) or enable `mergeGateways: true`, update `networkpolicy-gateway.yaml` to match the resulting proxy namespace and labels.

Next: [Production TLS & Hardening](./tls-production.md) or [Local k3s / k3d + `nip.io` Testing](./local-nip-io.md).
