import { defineConfig } from "vitepress";

export default defineConfig({
  title: "opencode-telegram",
  description:
    "Self-hosted OpenCode V2 remote coding server controlled via Telegram Forum Topics on Kubernetes.",
  base: process.env.DOCS_BASE || "/opencode-telegram/",
  cleanUrls: true,
  lastUpdated: true,

  themeConfig: {
    search: {
      provider: "local",
    },

    nav: [
      { text: "Getting Started", link: "/getting-started/prerequisites" },
      { text: "Architecture", link: "/architecture/overview" },
      { text: "Ingress", link: "/ingress/overview" },
      { text: "Operations", link: "/operations/telegram-commands" },
      {
        text: "Changelog",
        link: "https://github.com/PyDataBlog/opencode-telegram/blob/main/CHANGELOG.md",
      },
    ],

    sidebar: [
      {
        text: "Getting Started",
        items: [
          { text: "Host Prerequisites & k3s", link: "/getting-started/prerequisites" },
          { text: "Telegram Supergroup Setup", link: "/getting-started/telegram-setup" },
          { text: "Secrets & Deploy", link: "/getting-started/deploy" },
          { text: "Copilot OAuth & Laptop Access", link: "/getting-started/copilot-auth" },
        ],
      },
      {
        text: "Architecture",
        items: [
          { text: "Topology & Storage", link: "/architecture/overview" },
          { text: "Worktrees & Sessions", link: "/architecture/worktrees" },
          { text: "Security Boundaries", link: "/architecture/security" },
        ],
      },
      {
        text: "Ingress & Gateway API",
        items: [
          { text: "Overview & Threat Model", link: "/ingress/overview" },
          { text: "Envoy Gateway Setup", link: "/ingress/envoy-gateway" },
          { text: "Production TLS & Hardening", link: "/ingress/tls-production" },
          { text: "Local k3s / k3d + nip.io", link: "/ingress/local-nip-io" },
          { text: "SSE & WebSocket Streaming", link: "/ingress/streaming-notes" },
        ],
      },
      {
        text: "Operations",
        items: [
          { text: "Telegram Commands", link: "/operations/telegram-commands" },
          { text: "Upgrades & Rollbacks", link: "/operations/upgrades-rollbacks" },
          { text: "Troubleshooting", link: "/operations/troubleshooting" },
        ],
      },
      {
        text: "Contributing",
        items: [
          { text: "Local Development", link: "/contributing/development" },
          { text: "CI & Releases", link: "/contributing/ci-release" },
        ],
      },
    ],

    socialLinks: [
      { icon: "github", link: "https://github.com/PyDataBlog/opencode-telegram" },
    ],

    editLink: {
      pattern: "https://github.com/PyDataBlog/opencode-telegram/edit/main/docs/:path",
      text: "Edit this page on GitHub",
    },
  },
});
