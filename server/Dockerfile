# syntax=docker/dockerfile:1.7

# --- Parallel extractor stages (explicit version tags for Dependabot) ---
FROM ghcr.io/astral-sh/uv:0.13.15 AS uv
FROM ghcr.io/astral-sh/ruff:0.17.7 AS ruff
FROM golang:1.27.5-bookworm AS go

FROM rust:1.100.1-slim-bookworm AS rust
RUN rustup component add clippy rustfmt \
    && rm -rf /usr/local/rustup/toolchains/*/share/doc /usr/local/rustup/toolchains/*/share/man

FROM debian:bookworm-slim AS tools
SHELL ["/bin/bash", "-euo", "pipefail", "-c"]
ARG OPENCODE_VERSION=2.5.1
ARG OPENCODE_SHA256=44fb9fb3de611c98ea42a1f5b5fc016952044f69afafd392b86f867b64291def
ARG HELM_VERSION=4.3.3
ARG HELM_SHA256=6cdf79e68da335e67f615c89c9ff090ff4733dbfef5ee8fd5f93ffbdd7460656
ARG GH_VERSION=2.107.0
ARG GH_SHA256=3ff57ee1d323cf8ccb836f8fa4e59b9490aec0ebf596478e90f2ddd796bbb270

RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates curl tar \
    && rm -rf /var/lib/apt/lists/* \
    && mkdir -p /out/bin /out/libexec

RUN curl -fsSL "https://github.com/anomalyco/opencode/releases/download/v${OPENCODE_VERSION}/opencode-linux-x64.tar.gz" -o /tmp/opencode.tgz \
    && echo "${OPENCODE_SHA256}  /tmp/opencode.tgz" | sha256sum -c - \
    && tar -xzf /tmp/opencode.tgz -C /out/bin opencode \
    && chmod 0755 /out/bin/opencode

RUN curl -fsSL "https://get.helm.sh/helm-v${HELM_VERSION}-linux-amd64.tar.gz" -o /tmp/helm.tgz \
    && echo "${HELM_SHA256}  /tmp/helm.tgz" | sha256sum -c - \
    && tar -xzf /tmp/helm.tgz --strip-components=1 -C /out/bin linux-amd64/helm \
    && chmod 0755 /out/bin/helm

RUN curl -fsSL "https://github.com/cli/cli/releases/download/v${GH_VERSION}/gh_${GH_VERSION}_linux_amd64.tar.gz" -o /tmp/gh.tgz \
    && echo "${GH_SHA256}  /tmp/gh.tgz" | sha256sum -c - \
    && tar -xzf /tmp/gh.tgz --strip-components=2 -C /out/libexec "gh_${GH_VERSION}_linux_amd64/bin/gh" \
    && chmod 0755 /out/libexec/gh

# --- Final glibc multi-runtime workbench ---
FROM debian:bookworm-slim AS runtime
SHELL ["/bin/bash", "-euo", "pipefail", "-c"]

RUN rm -f /etc/apt/apt.conf.d/docker-clean \
    && printf 'Binary::apt::APT::Keep-Downloaded-Packages "true";\n' > /etc/apt/apt.conf.d/keep-cache

RUN --mount=type=cache,target=/var/cache/apt,sharing=locked \
    --mount=type=cache,target=/var/lib/apt,sharing=locked \
    apt-get update && apt-get install -y --no-install-recommends \
      ca-certificates \
      tzdata \
      tini \
      git \
      bash \
      ripgrep \
      curl \
      jq \
      openssh-client \
      build-essential \
      lld \
      pkg-config \
      libssl-dev \
      python3 \
      python3-venv \
      python3-dev

# Copy toolchains into immutable read-only /opt and /usr/local paths so PVC mounts at /cache never shadow shims
COPY --from=rust /usr/local/rustup /opt/rustup
COPY --from=rust /usr/local/cargo /opt/cargo
COPY --from=go /usr/local/go /usr/local/go
COPY --from=uv /uv /uvx /usr/local/bin/
COPY --from=ruff /ruff /usr/local/bin/
COPY --from=tools /out/bin/opencode /out/bin/helm /usr/local/bin/
COPY --from=tools /out/libexec/gh /usr/local/libexec/gh

COPY scripts/git-credential-github-secret /usr/local/bin/git-credential-github-secret
COPY scripts/gh-wrapper /usr/local/bin/gh

RUN chmod 0755 /usr/local/bin/git-credential-github-secret /usr/local/bin/gh \
    && chmod -R a+rX /opt/rustup /opt/cargo /usr/local/go \
    && git config --system credential.helper /usr/local/bin/git-credential-github-secret \
    && git config --system --add safe.directory '*' \
    && git config --system gc.auto 0 \
    && git config --system init.defaultBranch main \
    && groupadd -g 10001 opencode \
    && useradd -u 10001 -g 10001 -m -s /bin/bash opencode \
    && mkdir -p \
      /etc/opencode \
      /config/opencode \
      /data/opencode/share \
      /data/opencode/state \
      /data/opencode/helm/config \
      /data/opencode/helm/data \
      /workspaces \
      /cache/cargo \
      /cache/go/pkg/mod \
      /cache/go/build \
      /cache/uv \
      /cache/helm/cache \
      /cache/xdg \
    && chown -R 10001:10001 /home/opencode /config /data/opencode /workspaces /cache

ENV HOME=/home/opencode \
    SHELL=/bin/bash \
    PATH="/opt/cargo/bin:/usr/local/go/bin:/usr/local/bin:/usr/bin:/bin" \
    XDG_DATA_HOME=/data/opencode/share \
    XDG_STATE_HOME=/data/opencode/state \
    XDG_CONFIG_HOME=/config \
    XDG_CACHE_HOME=/cache/xdg \
    RUSTUP_HOME=/opt/rustup \
    CARGO_HOME=/cache/cargo \
    CARGO_BUILD_JOBS=4 \
    RUSTFLAGS="-C link-arg=-fuse-ld=lld" \
    GOPATH=/cache/go \
    GOMODCACHE=/cache/go/pkg/mod \
    GOCACHE=/cache/go/build \
    UV_CACHE_DIR=/cache/uv \
    UV_LINK_MODE=copy \
    UV_PYTHON_PREFERENCE=only-system \
    HELM_CACHE_HOME=/cache/helm/cache \
    HELM_CONFIG_HOME=/data/opencode/helm/config \
    HELM_DATA_HOME=/data/opencode/helm/data \
    OPENCODE_LOG_LEVEL=INFO

USER 10001:10001
WORKDIR /workspaces
EXPOSE 4096
STOPSIGNAL SIGTERM

ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["opencode", "serve", "--hostname", "0.0.0.0", "--port", "4096"]
