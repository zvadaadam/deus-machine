import { useCallback, useEffect, useRef, useState, type CSSProperties } from "react";
import { useTheme } from "@/app/providers";
import { cn } from "@/shared/lib/utils";
import {
  buildSandboxedFrameHost,
  buildSandboxedHtml,
  readDeusThemeTokens,
} from "../lib/sandboxedHtml";

interface SandboxedHtmlFrameProps {
  html: string;
  title: string;
  className?: string;
  style?: CSSProperties;
  /** Non-interactive miniature preview mode: disables scripts/focus/pointer input and hides scrollbars. */
  thumbnail?: boolean;
  /** Called when the user presses Escape while focus is inside the sandboxed iframe. */
  onEscape?: () => void;
}

function buildFrameSrcDoc(
  html: string,
  title: string,
  theme: "dark" | "light",
  thumbnail: boolean
): string {
  const inner = buildSandboxedHtml(html, theme, readDeusThemeTokens(theme), { thumbnail });
  return thumbnail ? inner : buildSandboxedFrameHost(inner, title);
}

/**
 * Renders untrusted standalone HTML inside an opaque-origin sandboxed iframe:
 * - Thumbnails (`thumbnail: true`) run with `sandbox=""` (zero scripts) and re-render on theme change.
 * - Interactive views wrap `sandbox="allow-scripts"` inside an outer `frame-src 'none'` srcDoc shell
 *   so self-navigation (`location.replace`, links) is blocked at the browser CSP boundary while
 *   syncing Deus theme tokens and Escape events via `postMessage`.
 */
export function SandboxedHtmlFrame({
  html,
  title,
  className,
  style,
  thumbnail = false,
  onEscape,
}: SandboxedHtmlFrameProps) {
  const { actualTheme } = useTheme();
  const iframeRef = useRef<HTMLIFrameElement>(null);
  const [snapshot, setSnapshot] = useState(() => ({
    html,
    title,
    thumbnail,
    theme: actualTheme,
    srcDoc: buildFrameSrcDoc(html, title, actualTheme, thumbnail),
  }));

  if (
    snapshot.html !== html ||
    snapshot.thumbnail !== thumbnail ||
    (!thumbnail && snapshot.title !== title) ||
    (thumbnail && snapshot.theme !== actualTheme)
  ) {
    setSnapshot({
      html,
      title,
      thumbnail,
      theme: actualTheme,
      srcDoc: buildFrameSrcDoc(html, title, actualTheme, thumbnail),
    });
  }

  const syncTheme = useCallback(() => {
    if (thumbnail) return;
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
  }, [actualTheme, thumbnail]);

  useEffect(() => {
    syncTheme();
  }, [syncTheme]);

  useEffect(() => {
    if (!onEscape || thumbnail) return;
    const handleMessage = (event: MessageEvent) => {
      if (
        event.source === iframeRef.current?.contentWindow &&
        event.data &&
        typeof event.data === "object" &&
        (event.data as { type?: unknown }).type === "deus:escape"
      ) {
        onEscape();
      }
    };
    window.addEventListener("message", handleMessage);
    return () => window.removeEventListener("message", handleMessage);
  }, [onEscape, thumbnail]);

  return (
    <iframe
      ref={iframeRef}
      title={title}
      sandbox={thumbnail ? "" : "allow-scripts"}
      referrerPolicy="no-referrer"
      srcDoc={snapshot.srcDoc}
      onLoad={thumbnail ? undefined : syncTheme}
      tabIndex={thumbnail ? -1 : undefined}
      aria-hidden={thumbnail ? true : undefined}
      style={style}
      className={cn(
        "bg-background h-full w-full border-0",
        thumbnail && "pointer-events-none select-none",
        className
      )}
    />
  );
}
