#!/usr/bin/env bash
set -euo pipefail

# Local k3s / k3d + Envoy Gateway + nip.io bootstrap & smoke-test helper.
# Single source of truth for the pinned Envoy Gateway Helm chart version.
ENVOY_GATEWAY_VERSION="${ENVOY_GATEWAY_VERSION:-v1.10.1}"
NAMESPACE="${NAMESPACE:-opencode}"
HOSTNAME="${HOSTNAME:-opencode.127.0.0.1.nip.io}"
TLS_SECRET_NAME="${TLS_SECRET_NAME:-opencode-gateway-tls}"
OVERLAY_DIR="${OVERLAY_DIR:-k8s/overlays/local-nipio}"

usage() {
  cat <<EOF
Usage: $0 [install-gateway|create-tls|apply|verify|all]

Environment variables:
  ENVOY_GATEWAY_VERSION  Pinned Envoy Gateway chart version (default: ${ENVOY_GATEWAY_VERSION})
  NAMESPACE              Target Kubernetes namespace (default: ${NAMESPACE})
  HOSTNAME               Local nip.io / localhost hostname (default: ${HOSTNAME})
  TLS_SECRET_NAME        TLS Secret name in NAMESPACE (default: ${TLS_SECRET_NAME})
  OVERLAY_DIR            Kustomize overlay directory (default: ${OVERLAY_DIR})
EOF
}

require_cmd() {
  command -v "$1" >/dev/null 2>&1 || {
    echo "Missing required command: $1" >&2
    exit 1
  }
}

install_gateway() {
  require_cmd helm
  require_cmd kubectl
  echo "Installing Envoy Gateway ${ENVOY_GATEWAY_VERSION} into envoy-gateway-system..."
  helm upgrade --install eg oci://docker.io/envoyproxy/gateway-helm \
    --version "${ENVOY_GATEWAY_VERSION}" \
    --namespace envoy-gateway-system \
    --create-namespace \
    --wait \
    --timeout 5m
  kubectl -n envoy-gateway-system rollout status deploy/envoy-gateway --timeout=180s
}

create_tls() {
  require_cmd kubectl
  kubectl apply -f k8s/base/namespace.yaml

  local tmpdir
  tmpdir="$(mktemp -d)"
  trap 'rm -rf "$tmpdir"' RETURN

  if command -v mkcert >/dev/null 2>&1; then
    echo "Minting locally trusted TLS cert for ${HOSTNAME} via mkcert..."
    mkcert -cert-file "${tmpdir}/tls.crt" -key-file "${tmpdir}/tls.key" "${HOSTNAME}"
    echo "Tip for OpenCode CLI: export NODE_EXTRA_CA_CERTS=\"\$(mkcert -CAROOT)/rootCA.pem\""
  else
    require_cmd openssl
    echo "mkcert not found; generating self-signed SAN TLS cert for ${HOSTNAME} via openssl..."
    openssl req -x509 -newkey rsa:2048 -nodes -days 30 \
      -keyout "${tmpdir}/tls.key" \
      -out "${tmpdir}/tls.crt" \
      -subj "/CN=${HOSTNAME}" \
      -addext "basicConstraints=critical,CA:FALSE" \
      -addext "subjectAltName=DNS:${HOSTNAME}"
  fi

  kubectl -n "${NAMESPACE}" create secret tls "${TLS_SECRET_NAME}" \
    --cert="${tmpdir}/tls.crt" \
    --key="${tmpdir}/tls.key" \
    --dry-run=client -o yaml | kubectl apply -f -
}

apply_overlay() {
  require_cmd kubectl
  echo "Applying ${OVERLAY_DIR}..."
  kubectl apply -k "${OVERLAY_DIR}"
  kubectl -n "${NAMESPACE}" wait --for=condition=Programmed gateway/opencode-gateway --timeout=120s
}

verify_gateway() {
  require_cmd curl
  local pw="${OPENCODE_PASSWORD:-}"
  if [[ -z "${pw}" ]]; then
    echo "Set OPENCODE_PASSWORD in the environment to run authenticated smoke checks." >&2
    exit 1
  fi

  local curl_tls_args=()
  if command -v mkcert >/dev/null 2>&1 && [[ -f "$(mkcert -CAROOT)/rootCA.pem" ]]; then
    curl_tls_args=(--cacert "$(mkcert -CAROOT)/rootCA.pem")
  else
    curl_tls_args=(-k)
  fi

  echo "1. Checking HTTP -> HTTPS 301 redirect..."
  local redirect_code
  redirect_code="$(curl -s -o /dev/null -w '%{http_code}' "http://${HOSTNAME}/api/info")"
  [[ "${redirect_code}" == "301" ]] || { echo "Expected 301 redirect, got ${redirect_code}" >&2; exit 1; }

  echo "2. Checking unauthenticated /api/info returns 401..."
  local unauth_code
  unauth_code="$(curl "${curl_tls_args[@]}" -s -o /dev/null -w '%{http_code}' "https://${HOSTNAME}/api/info")"
  [[ "${unauth_code}" == "401" ]] || { echo "Expected 401 unauthenticated, got ${unauth_code}" >&2; exit 1; }

  echo "3. Checking authenticated /api/info returns 200..."
  local auth_code
  auth_code="$(curl "${curl_tls_args[@]}" -s -o /dev/null -w '%{http_code}' -u "opencode:${pw}" "https://${HOSTNAME}/api/info")"
  [[ "${auth_code}" == "200" ]] || { echo "Expected 200 authenticated, got ${auth_code}" >&2; exit 1; }

  echo "4. Checking SSE /api/event delivers immediate server.connected frame..."
  local sse_sample
  sse_sample="$(curl "${curl_tls_args[@]}" -sN --max-time 5 -u "opencode:${pw}" "https://${HOSTNAME}/api/event" || true)"
  grep -q "server.connected" <<<"${sse_sample}" || {
    echo "Did not receive initial server.connected SSE frame within 5s" >&2
    exit 1
  }

  echo "All Gateway smoke checks passed for https://${HOSTNAME}"
}

cmd="${1:-all}"
case "${cmd}" in
  install-gateway) install_gateway ;;
  create-tls)      create_tls ;;
  apply)           apply_overlay ;;
  verify)          verify_gateway ;;
  all)
    install_gateway
    create_tls
    apply_overlay
    ;;
  -h|--help|help) usage ;;
  *)
    usage >&2
    exit 1
    ;;
esac
