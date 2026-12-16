# Changelog

## [0.1.6](https://github.com/PyDataBlog/opencode-telegram/compare/v0.1.5...v0.1.6) (2026-12-16)


### Features

* add opt-in tailscale kubernetes operator ingress overlay ([#22](https://github.com/PyDataBlog/opencode-telegram/issues/22)) ([fb5f73a](https://github.com/PyDataBlog/opencode-telegram/commit/fb5f73a43568f8ecee1ca62336115915803b51fa))


### Bug Fixes

* fix self-signed openssl fallback in dev-gateway.sh ([#21](https://github.com/PyDataBlog/opencode-telegram/issues/21)) ([95dd598](https://github.com/PyDataBlog/opencode-telegram/commit/95dd59877628afd2eb36238d3d968b65a01a44d7))

## [0.1.5](https://github.com/PyDataBlog/opencode-telegram/compare/v0.1.4...v0.1.5) (2026-12-16)


### Bug Fixes

* remove experimental.server.pair deny blocking non-loopback pod traffic ([#19](https://github.com/PyDataBlog/opencode-telegram/issues/19)) ([3b8e362](https://github.com/PyDataBlog/opencode-telegram/commit/3b8e36233288e04c4550968156844327368fa4de))

## [0.1.4](https://github.com/PyDataBlog/opencode-telegram/compare/v0.1.3...v0.1.4) (2026-12-16)


### Bug Fixes

* bump k8s image tags to v0.1.3 and auto-sync via release-please ([#17](https://github.com/PyDataBlog/opencode-telegram/issues/17)) ([a293c50](https://github.com/PyDataBlog/opencode-telegram/commit/a293c5006a4064aa67ddd342941ea4c505ce0966))

## [0.1.3](https://github.com/PyDataBlog/opencode-telegram/compare/v0.1.2...v0.1.3) (2026-12-16)


### Code Refactoring

* simplify bash scripts, dockerfiles, and ci workflows ([#11](https://github.com/PyDataBlog/opencode-telegram/issues/11)) ([6f0e7d0](https://github.com/PyDataBlog/opencode-telegram/commit/6f0e7d0331a53b5da061cac2f552bba5a312b86f))
* simplify k8s manifests and unify opencode config ([#12](https://github.com/PyDataBlog/opencode-telegram/issues/12)) ([dff9a88](https://github.com/PyDataBlog/opencode-telegram/commit/dff9a8891bd8a2be131730bab67dd3354deb179a))
* simplify telegram bot and remove dead code ([#14](https://github.com/PyDataBlog/opencode-telegram/issues/14)) ([d58ec31](https://github.com/PyDataBlog/opencode-telegram/commit/d58ec31e4ed8024e66aa077a060de9a0dd7f53d0))

## [0.1.2](https://github.com/PyDataBlog/opencode-telegram/compare/v0.1.1...v0.1.2) (2026-12-15)


### Features

* add envoy gateway ingress overlay and local nip.io testing ([#7](https://github.com/PyDataBlog/opencode-telegram/issues/7)) ([9016d4b](https://github.com/PyDataBlog/opencode-telegram/commit/9016d4bde04e4ced165e26e5b6f8ed81cd79b26e))

## [0.1.1](https://github.com/PyDataBlog/opencode-telegram/compare/v0.1.0...v0.1.1) (2026-12-15)


### Features

* initial opencode-telegram k8s scaffold ([31bcbb0](https://github.com/PyDataBlog/opencode-telegram/commit/31bcbb0ed81fe005c5bf92c5fae73b810a7c3872))


### Bug Fixes

* resolve ci permissions, trivy rootfs check, and dependabot k8s ignore ([#2](https://github.com/PyDataBlog/opencode-telegram/issues/2)) ([f508dc9](https://github.com/PyDataBlog/opencode-telegram/commit/f508dc91e43b5eb7bc5cc28de6cb561b03dcc1ce))
