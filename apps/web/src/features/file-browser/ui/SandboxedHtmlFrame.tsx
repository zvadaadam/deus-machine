import { useCallback, useEffect, useRef, useState } from "react";
import { useTheme } from "@/app/providers";
import { cn } from "@/shared/lib/utils";
import { buildSandboxedHtml, readDeusThemeTokens } from "../lib/sandboxedHtml";

interface SandboxedHtmlFrameProps {
  html: string;
  title: string;
  className?: string;
}

/**
 * Renders untrusted standalone HTML inside an opaque-origin sandboxed iframe
 * (`sandbox="allow-scripts"`, no `allow-same-origin`, strict offline CSP)
 * while syncing Deus theme tokens live via `postMessage`.
 */
export function SandboxedHtmlFrame({ html, title, className }: SandboxedHtmlFrameProps) {
  const { actualTheme } = useTheme();
  const iframeRef = useRef<HTMLIFrameElement>(null);
  const [snapshot, setSnapshot] = useState(() => ({
    html,
    srcDoc: buildSandboxedHtml(html, actualTheme, readDeusThemeTokens(actualTheme)),
  }));

  if (snapshot.html !== html) {
    setSnapshot({
      html,
      srcDoc: buildSandboxedHtml(html, actualTheme, readDeusThemeTokens(actualTheme)),
    });
  }

  const syncTheme = useCallback(() => {
    const frame = iframeRef.current;
    if (!frame?.contentWindow) return;
    frame.contentWindow.postMessage(
      {
        type: "deus:theme",
        theme: actualTheme,
        tokens: readDeusThemeTokens(actualTheme),
      },
      "*"
    );
  }, [actualTheme]);

  useEffect(() => {
    syncTheme();
  }, [syncTheme]);

  return (
    <iframe
      ref={iframeRef}
      title={title}
      sandbox="allow-scripts"
      referrerPolicy="no-referrer"
      srcDoc={snapshot.srcDoc}
      onLoad={syncTheme}
      className={cn("bg-background h-full w-full border-0", className)}
    />
  );
}
