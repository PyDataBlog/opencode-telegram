---
layout: home

hero:
  name: opencode-telegram
  text: Self-Hosted OpenCode V2 via Telegram
  tagline: Single-node Kubernetes coding server with Forum Topic task isolation, Git worktrees, and zero exposed inbound ports by default.
  actions:
    - theme: brand
      text: Get Started
      link: /getting-started/prerequisites
    - theme: alt
      text: Architecture
      link: /architecture/overview
    - theme: alt
      text: View on GitHub
      link: https://github.com/PyDataBlog/opencode-telegram

features:
  - title: Zero Exposed Ports by Default
    details: Outbound Telegram long polling with ClusterIP-only OpenCode server access and strict Kubernetes NetworkPolicy isolation.
  - title: 1 Topic = 1 Session = 1 Worktree
    details: Run parallel coding tasks on the same repository in isolated Git worktrees under /workspaces/.worktrees.
  - title: Hardened Multi-Runtime Workbench
    details: Non-root Debian glibc server with Python (uv/ruff), Go, Rust (lld), Helm, git, and gh alongside a distroless Bun bot.
  - title: Interactive Mobile Approvals
    details: High-impact Git and GitHub MCP mutations pause for one-tap Telegram confirmation with durable SQLite state.
---
