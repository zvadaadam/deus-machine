import { useCallback, useEffect, useRef, useState, type CSSProperties } from "react";
import { useTheme } from "@/app/providers";
import { cn } from "@/shared/lib/utils";
import { buildSandboxedHtml, readDeusThemeTokens } from "../lib/sandboxedHtml";

interface SandboxedHtmlFrameProps {
  html: string;
  title: string;
  className?: string;
  style?: CSSProperties;
  /** Non-interactive miniature preview mode: disables focus/pointer input and hides scrollbars. */
  thumbnail?: boolean;
  /** Called when the user presses Escape while focus is inside the sandboxed iframe. */
  onEscape?: () => void;
}

/**
 * Renders untrusted standalone HTML inside an opaque-origin sandboxed iframe
 * (`sandbox="allow-scripts"`, no `allow-same-origin`, strict offline CSP)
 * while syncing Deus theme tokens live via `postMessage`.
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
    thumbnail,
    srcDoc: buildSandboxedHtml(html, actualTheme, readDeusThemeTokens(actualTheme), { thumbnail }),
  }));

  if (snapshot.html !== html || snapshot.thumbnail !== thumbnail) {
    setSnapshot({
      html,
      thumbnail,
      srcDoc: buildSandboxedHtml(html, actualTheme, readDeusThemeTokens(actualTheme), {
        thumbnail,
      }),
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
      sandbox="allow-scripts"
      referrerPolicy="no-referrer"
      srcDoc={snapshot.srcDoc}
      onLoad={syncTheme}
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
