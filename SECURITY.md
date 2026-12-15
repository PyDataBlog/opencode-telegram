# Security Policy

## Supported Versions

Security fixes are applied to the latest release on the `main` branch.

## Reporting a Vulnerability

Please **do not** open a public GitHub issue for security vulnerabilities.

Instead, report vulnerabilities privately via [GitHub Security Advisories](https://github.com/PyDataBlog/opencode-telegram/security/advisories/new).

Include as much detail as possible:
- Affected component (`opencode-server`, `telegram-bot`, `k8s/`, or CI/CD workflows)
- Steps to reproduce or proof of concept
- Potential impact and any suggested remediation

We will acknowledge receipt promptly and coordinate a fix and disclosure timeline.

## Deployment Security Baseline

- The default Kubernetes deployment exposes **zero inbound ports**; `telegram-bot` uses outbound long polling and `NetworkPolicy` isolates `opencode-server:4096` to `telegram-bot`.
- Never commit real `Secret` manifests, `.env` files, kubeconfigs, PATs, or TLS private keys.
- Use fine-grained GitHub PATs scoped to selected repositories only (without `Workflows`, `Administration`, or repository deletion permissions).
