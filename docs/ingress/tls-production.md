# Production TLS & Exposure Hardening

## TLS Certificate (`opencode-gateway-tls`)

`Gateway/opencode-gateway` terminates TLS on `:443` using Secret `opencode-gateway-tls` (`type: kubernetes.io/tls`) in the `opencode` namespace.

- **With `cert-manager`:** Point a `Certificate` resource in `opencode` (`secretName: opencode-gateway-tls`) at your Let's Encrypt `ClusterIssuer`, or annotate the `Gateway` with `cert-manager.io/cluster-issuer`.
- **Manual / out-of-band:** Create the Secret directly with `kubectl -n opencode create secret tls opencode-gateway-tls --cert=... --key=...`.

Both `Gateway` listeners (`http` and `https`) pin `allowedRoutes.namespaces.from: Same` and an explicit `hostname`, and both `HTTPRoute` resources pin `sectionName` (`http` for the `301` redirect, `https` for the backend) so Basic Auth credentials are never served on `:80`.

## Security Policies Included in `k8s/overlays/gateway/policies.yaml`

| Policy | Setting | Purpose |
| :--- | :--- | :--- |
| `ClientTrafficPolicy` | `tls.minVersion: "1.3"`, `requestReceivedTimeout: 15s`, `connectionLimit.value: 100` | Enforces modern TLS and prevents Slowloris / connection exhaustion without overriding SSE idle timeouts |
| `BackendTrafficPolicy` | `rateLimit.local` (`120/min` per source IP), `circuitBreaker` (`64` connections/requests) | Mitigates Basic Auth brute-forcing and protects single-replica `opencode-server` / `telegram-bot` |
| `SecurityPolicy` | `authorization.defaultAction: Deny`, `clientCIDRs` allowlist (private + Tailscale) | Prevents accidental public exposure of static Basic Auth |

## Browser Security Headers

`k8s/overlays/gateway/httproute.yaml` attaches `ResponseHeaderModifier` headers to HTTPS responses:

- `X-Frame-Options: DENY` and `Content-Security-Policy: frame-ancestors 'none'` (anti-clickjacking)
- `X-Content-Type-Options: nosniff`
- `Referrer-Policy: no-referrer`
- `Strict-Transport-Security: max-age=31536000` *(omitted in `k8s/overlays/local-nipio`)*

## Public Internet Access

If you must reach the Gateway over the public internet rather than Tailscale/WireGuard:

1. Narrow `SecurityPolicy.spec.authorization.rules[].principal.clientCIDRs` to your static operator CIDR, **or**
2. Layer `SecurityPolicy.spec.oidc` or `SecurityPolicy.spec.extAuth` (Authentik, Authelia, Keycloak, `oauth2-proxy`) for MFA-backed sessions independent of `OPENCODE_PASSWORD`.
3. If traffic arrives through an upstream load balancer/CDN, configure `ClientTrafficPolicy.spec.clientIPDetection` so `X-Forwarded-For` cannot be spoofed to bypass IP allowlists.
