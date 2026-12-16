#!/usr/bin/env bash
set -euo pipefail

# Local k3s / k3d + Envoy Gateway + nip.io bootstrap & smoke-test helper.
# Single source of truth for the pinned Envoy Gateway Helm chart version.
ENVOY_GATEWAY_VERSION="${ENVOY_GATEWAY_VERSION:-v1.10.1}"
NAMESPACE="${NAMESPACE:-opencode}"
GATEWAY_HOST="${GATEWAY_HOST:-opencode.127.0.0.1.nip.io}"
TLS_SECRET_NAME="${TLS_SECRET_NAME:-opencode-gateway-tls}"
OVERLAY_DIR="${OVERLAY_DIR:-k8s/overlays/local-nipio}"

install_gateway() {
	helm upgrade --install eg oci://docker.io/envoyproxy/gateway-helm \
		--version "${ENVOY_GATEWAY_VERSION}" --namespace envoy-gateway-system \
		--create-namespace --wait --timeout 5m
}

mkcert_caroot() {
	if command -v mkcert >/dev/null 2>&1; then
		mkcert -CAROOT
	elif command -v mkcert.exe >/dev/null 2>&1 && command -v wslpath >/dev/null 2>&1; then
		wslpath -u "$(mkcert.exe -CAROOT | tr -d '\r')"
	fi
}

create_tls() {
	kubectl create namespace "${NAMESPACE}" --dry-run=client -o yaml | kubectl apply -f -
	local tmpdir caroot
	tmpdir="$(mktemp -d)"
	trap 'rm -rf "$tmpdir"; trap - RETURN' RETURN

	if command -v mkcert >/dev/null 2>&1; then
		mkcert -cert-file "${tmpdir}/tls.crt" -key-file "${tmpdir}/tls.key" "${GATEWAY_HOST}"
	elif command -v mkcert.exe >/dev/null 2>&1 && command -v wslpath >/dev/null 2>&1; then
		mkcert.exe -cert-file "$(wslpath -w "${tmpdir}/tls.crt")" -key-file "$(wslpath -w "${tmpdir}/tls.key")" "${GATEWAY_HOST}"
	else
		# Omit CA:FALSE on a self-signed fallback; Chromium rejects self-signed CA:FALSE certs as non-overridable.
		openssl req -x509 -newkey rsa:2048 -nodes -days 30 \
			-keyout "${tmpdir}/tls.key" -out "${tmpdir}/tls.crt" -subj "/CN=${GATEWAY_HOST}" \
			-addext "subjectAltName=DNS:${GATEWAY_HOST}" -addext "extendedKeyUsage=serverAuth"
	fi

	caroot="$(mkcert_caroot || true)"
	if [[ -n "$caroot" && -f "${caroot}/rootCA.pem" ]]; then
		echo "Tip for OpenCode CLI: export NODE_EXTRA_CA_CERTS=\"${caroot}/rootCA.pem\""
	fi

	kubectl -n "${NAMESPACE}" create secret tls "${TLS_SECRET_NAME}" \
		--cert="${tmpdir}/tls.crt" --key="${tmpdir}/tls.key" \
		--dry-run=client -o yaml | kubectl apply -f -
}

apply_overlay() {
	kubectl apply -k "${OVERLAY_DIR}"
	kubectl -n "${NAMESPACE}" wait --for=condition=Programmed gateway/opencode-gateway --timeout=120s
}

check_code() {
	local want="$1" url="$2"
	shift 2
	local got
	got="$(curl -s -o /dev/null -w '%{http_code}' "$@" "$url")"
	[[ "$got" == "$want" ]] || {
		echo "FAIL $url: expected $want, got $got" >&2
		exit 1
	}
}

verify_gateway() {
	: "${OPENCODE_PASSWORD:?Set OPENCODE_PASSWORD to run authenticated smoke checks.}"
	local tls=(-k) caroot
	caroot="$(mkcert_caroot || true)"
	if [[ -n "$caroot" && -f "${caroot}/rootCA.pem" ]]; then
		tls=(--cacert "${caroot}/rootCA.pem")
	fi

	check_code 301 "http://${GATEWAY_HOST}/api/info"
	check_code 401 "https://${GATEWAY_HOST}/api/info" "${tls[@]}"
	check_code 200 "https://${GATEWAY_HOST}/api/info" "${tls[@]}" -u "opencode:${OPENCODE_PASSWORD}"

	local sse
	sse="$(curl "${tls[@]}" -sN --max-time 5 -u "opencode:${OPENCODE_PASSWORD}" "https://${GATEWAY_HOST}/api/event" || true)"
	grep -q "server.connected" <<<"$sse" || {
		echo "FAIL: no server.connected SSE frame within 5s" >&2
		exit 1
	}
	echo "All Gateway smoke checks passed for https://${GATEWAY_HOST}"
}

case "${1:-all}" in
install-gateway) install_gateway ;;
create-tls) create_tls ;;
apply) apply_overlay ;;
verify) verify_gateway ;;
all)
	install_gateway
	create_tls
	apply_overlay
	;;
*)
	echo "Usage: $0 [install-gateway|create-tls|apply|verify|all]" >&2
	exit 1
	;;
esac
