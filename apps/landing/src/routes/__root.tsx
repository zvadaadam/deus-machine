import type { ReactNode } from "react";
import { HeadContent, Outlet, Scripts, createRootRoute } from "@tanstack/react-router";
import geist from "@fontsource-variable/geist/files/geist-latin-wght-normal.woff2?url";
import appCss from "../styles.css?url";

const SITE = "https://deusmachine.ai";
const TITLE = "Deus Machine: a swarm of agents, one channel";
const DESCRIPTION =
  "Tell the coordinator what you need. It puts Claude Code, Codex and Gemini to work, then reports back. Open source, for Mac and Linux.";
const PREVIEW_ALT =
  "A swarm of agents. One channel. The Deus window: a list of workspaces and the coordinator’s reports.";
const INK = "#0b0b0b";

export const Route = createRootRoute({
  head: () => ({
    meta: [
      { charSet: "utf-8" },
      { name: "viewport", content: "width=device-width, initial-scale=1" },
      { title: TITLE },
      { name: "description", content: DESCRIPTION },
      { name: "theme-color", content: INK },
      { name: "color-scheme", content: "dark" },
      { property: "og:title", content: TITLE },
      { property: "og:description", content: DESCRIPTION },
      { property: "og:type", content: "website" },
      { property: "og:url", content: `${SITE}/` },
      { property: "og:image", content: `${SITE}/social.png` },
      { property: "og:image:width", content: "1200" },
      { property: "og:image:height", content: "630" },
      { property: "og:image:alt", content: PREVIEW_ALT },
      { name: "twitter:card", content: "summary_large_image" },
      { name: "twitter:title", content: TITLE },
      { name: "twitter:description", content: DESCRIPTION },
      { name: "twitter:image", content: `${SITE}/social.png` },
      { name: "twitter:image:alt", content: PREVIEW_ALT },
    ],
    // In the document itself, so nothing behind the page is ever white: not the first paint, and
    // not the space a scroll bounces into.
    styles: [{ children: `html,body{background:${INK}}html{color-scheme:dark}` }],
    links: [
      { rel: "canonical", href: `${SITE}/` },
      { rel: "preload", href: geist, as: "font", type: "font/woff2", crossOrigin: "anonymous" },
      { rel: "stylesheet", href: appCss },
      { rel: "icon", type: "image/svg+xml", href: "/favicon.svg" },
      { rel: "icon", type: "image/png", href: "/favicon.png" },
      { rel: "apple-touch-icon", href: "/logo192.png" },
      { rel: "manifest", href: "/manifest.json" },
    ],
  }),
  shellComponent: RootDocument,
  component: RootComponent,
});

function RootComponent() {
  return <Outlet />;
}

function RootDocument({ children }: { children: ReactNode }) {
  return (
    <html lang="en">
      <head>
        <HeadContent />
      </head>
      <body>
        {children}
        <Scripts />
      </body>
    </html>
  );
}
