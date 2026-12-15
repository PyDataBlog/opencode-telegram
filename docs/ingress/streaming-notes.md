# SSE & WebSocket Streaming Notes

OpenCode V2 relies on long-lived **Server-Sent Events** (`/api/event`) and **WebSockets** (PTY terminal endpoints) alongside normal REST and static UI requests.

## Split `HTTPRoute` Timeouts

Envoy's default route timeout is **15s** and its default HTTP Connection Manager `stream_idle_timeout` is **5m**. To keep streams alive without disabling timeouts globally:

- **Rule 0 (streaming & upgrade paths):** `/api/event`, `/api/pty`, `/api/experimental/persistent-pty`, `/api/experimental/client-mcp`, `/api/experimental/browser/tunnel`, and `/api/session` set `timeouts.request: "0s"`. Envoy Gateway translates this into both `route.timeout: 0s` and `route.idle_timeout: 0s`.
- **Rule 1 (catch-all `/`):** Static Web UI assets and fast metadata endpoints keep a bounded `timeouts.request: "60s"`.

## Protocol Guardrails (Do Not Break These)

1. **Do not set `ClientTrafficPolicy.spec.timeout.http.streamIdleTimeout`:** Setting a listener-level `streamIdleTimeout` causes Envoy Gateway to stop auto-disabling `route.idle_timeout` on `request: "0s"` routes, which will kill idle PTY WebSockets after that timeout unless a route-level `BackendTrafficPolicy` overrides `streamIdleTimeout: "0s"`.
2. **Do not enable `BackendTrafficPolicy.spec.requestBuffer` or response compression:** Request buffering disables default WebSocket upgrades, and compression can batch SSE chunks and trip Web UI connect timeouts.
3. **Do not rewrite the `Host` header:** OpenCode V2's PTY WebSocket handlers validate `new URL(Origin).host === Host`. Envoy Gateway preserves `Host` by default.
4. **Keep `appProtocol: http` on `Service/opencode-server` port `4096`:** Guarantees Envoy speaks HTTP/1.1 upstream (clean WebSocket `Upgrade` without RFC 8441 Extended CONNECT mismatches) while clients still benefit from HTTP/2 downstream to Envoy.
5. **Same-origin CORS:** OpenCode V2 already permits same-host origins (`Origin.host === Host`) and `https://*.opencode.ai`. Only pass `--cors <origin>` to `opencode serve` if connecting from a custom third-party origin.
