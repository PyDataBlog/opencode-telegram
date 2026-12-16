#!/usr/bin/env bash
set -euo pipefail

# Tailscale Kubernetes Operator bootstrap & smoke-test helper.
# Single source of truth for the pinned Tailscale Operator Helm chart version.
TAILSCALE_OPERATOR_VERSION="${TAILSCALE_OPERATOR_VERSION:-1.106.5}"
TAILSCALE_NAMESPACE="${TAILSCALE_NAMESPACE:-tailscale}"
NAMESPACE="${NAMESPACE:-opencode}"
INGRESS_NAME="${INGRESS_NAME:-opencode-tailscale}"
OVERLAY_DIR="${OVERLAY_DIR:-k8s/overlays/tailscale}"

install_operator() {
	: "${TAILSCALE_OAUTH_CLIENT_ID:?Set TAILSCALE_OAUTH_CLIENT_ID (OAuth client with Devices:Core & Keys:Auth Keys write).}"
	: "${TAILSCALE_OAUTH_CLIENT_SECRET:?Set TAILSCALE_OAUTH_CLIENT_SECRET.}"

	helm repo add tailscale https://pkgs.tailscale.com/helmcharts >/dev/null 2>&1 || true
	helm repo update tailscale >/dev/null
	# Pipe OAuth values via stdin so credentials never appear in process argv
	helm upgrade --install tailscale-operator tailscale/tailscale-operator \
		--version "${TAILSCALE_OPERATOR_VERSION}" \
		--namespace "${TAILSCALE_NAMESPACE}" \
		--create-namespace \
		--wait --timeout 5m \
		-f - <<EOF
oauth:
  clientId: "${TAILSCALE_OAUTH_CLIENT_ID}"
  clientSecret: "${TAILSCALE_OAUTH_CLIENT_SECRET}"
EOF
}

discover_host() {
	if [[ -n "${TAILSCALE_HOST:-}" ]]; then
		echo "${TAILSCALE_HOST}"
		return 0
	fi
	local host=""
	for _ in $(seq 1 60); do
		host="$(kubectl -n "${NAMESPACE}" get ingress "${INGRESS_NAME}" -o jsonpath='{.status.loadBalancer.ingress[0].hostname}' 2>/dev/null || true)"
		if [[ -n "$host" ]]; then
			echo "$host"
			return 0
		fi
		sleep 2
	done
	echo "FAIL: Ingress/${INGRESS_NAME} did not publish a MagicDNS hostname within 120s" >&2
	return 1
}

apply_overlay() {
	kubectl apply -k "${OVERLAY_DIR}"
	local host
	host="$(discover_host)"
	echo "Tailscale Ingress ready: https://${host}"
}

verify_tailscale() {
	: "${OPENCODE_PASSWORD:?Set OPENCODE_PASSWORD to run authenticated smoke checks.}"
	local host code sse
	host="$(discover_host)"

	# First HTTPS request lazily provisions the Let's Encrypt cert (~15-60s); retry until ready
	code=""
	for _ in $(seq 1 18); do
		code="$(curl -s -o /dev/null -w '%{http_code}' --max-time 10 "https://${host}/api/info" || true)"
		[[ "$code" == "401" ]] && break
		sleep 5
	done
	[[ "$code" == "401" ]] || {
		echo "FAIL https://${host}/api/info (unauth): expected 401, got ${code:-timeout}" >&2
		exit 1
	}

	code="$(curl -s -o /dev/null -w '%{http_code}' --max-time 10 -u "opencode:${OPENCODE_PASSWORD}" "https://${host}/api/info")"
	[[ "$code" == "200" ]] || {
		echo "FAIL https://${host}/api/info (auth): expected 200, got ${code}" >&2
		exit 1
	}

	sse="$(curl -sN --max-time 5 -u "opencode:${OPENCODE_PASSWORD}" "https://${host}/api/event" || true)"
	grep -q "server.connected" <<<"$sse" || {
		echo "FAIL: no server.connected SSE frame within 5s" >&2
		exit 1
	}
	echo "All Tailscale smoke checks passed for https://${host}"
}

case "${1:-all}" in
install-operator) install_operator ;;
apply) apply_overlay ;;
verify) verify_tailscale ;;
all)
	install_operator
	apply_overlay
	;;
*)
	echo "Usage: $0 [install-operator|apply|verify|all]" >&2
	exit 1
	;;
esac
