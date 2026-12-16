import { defineConfig } from "vitepress";

export default defineConfig({
  title: "opencode-telegram",
  description:
    "Self-hosted OpenCode V2 remote coding server controlled via Telegram Forum Topics on Kubernetes.",
  base: process.env.DOCS_BASE || "/opencode-telegram/",
  cleanUrls: true,
  lastUpdated: true,

  themeConfig: {
    outline: [2, 3],
    search: { provider: "local" },

    nav: [
      { text: "Getting Started", link: "/getting-started" },
      { text: "Architecture", link: "/architecture" },
      { text: "Ingress", link: "/ingress" },
      { text: "Operations", link: "/operations" },
      {
        text: "Changelog",
        link: "https://github.com/PyDataBlog/opencode-telegram/blob/main/CHANGELOG.md",
      },
    ],

    sidebar: [
      { text: "Getting Started", link: "/getting-started" },
      { text: "Architecture & Security", link: "/architecture" },
      { text: "Remote Access & Ingress", link: "/ingress" },
      { text: "Operations & Commands", link: "/operations" },
      { text: "Contributing & CI", link: "/contributing" },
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
