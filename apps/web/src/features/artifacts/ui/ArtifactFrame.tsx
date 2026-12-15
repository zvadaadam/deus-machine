import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
} from "react";
import { Loader2 } from "lucide-react";
import {
  ARTIFACT_ERROR_EVENT,
  ARTIFACT_FRAME_SANDBOX,
  ARTIFACT_KEY_EVENT,
  ARTIFACT_READY_EVENT,
  ARTIFACT_THEME_EVENT,
  MAX_ARTIFACT_PAGE_ERROR_CHARS,
  MAX_ARTIFACT_PAGE_ERRORS,
  buildPreparedArtifactHtml,
  type ArtifactThemeSnapshot,
} from "@shared/artifacts";
import { native } from "@/platform/native";
import { cn } from "@/shared/lib/utils";
import { useArtifactTheme } from "../lib/themeSnapshot";

export interface ArtifactFrameProps {
  /** Raw compiled HTML from artifact version (with embedded data/theme/tokens). */
  html: string;
  title: string;
  /** Stable identifier for Electron's `deus-artifact://<pageId>/<version>` cache. */
  pageKey: string;
  version?: number;
  className?: string;
  style?: CSSProperties;
  /** Miniature preview mode: disables scrollbars and pointer interaction. */
  thumbnail?: boolean;
  /**
   * Static scriptless mode (`sandbox=""`): skips `deus-artifact://`, executes zero
   * scripts, and re-renders on theme change. Used for static board preview cards.
   */
  disableScripts?: boolean;
  /**
   * Strictly offline CSP (`OFFLINE_ARTIFACT_SANDBOX_POLICY`, zero external network
   * origins). Always renders via double-sandboxed `srcDoc` (used for file-browser
   * `.html` previews).
   */
  offlineOnly?: boolean;
  /** Fit a wide layout in the gallery, keeping in-chat previews large enough to read. */
  scaled?: boolean;
  /** Enable pointer/keyboard interaction + DOM annotation inspector bridge. */
  interactive?: boolean;
  /** Focus the interactive iframe automatically on first load (for slide decks, pan/zoom). */
  autoFocusFrame?: boolean;
  /** Forwarded keyboard shortcuts when focus is inside the artifact frame. */
  onShortcutKey?: (payload: {
    key: string;
    metaKey: boolean;
    ctrlKey: boolean;
    shiftKey: boolean;
    altKey: boolean;
  }) => void;
  /** Called once the iframe finishes loading. */
  onFrameLoad?: (iframe: HTMLIFrameElement) => void;
  /**
   * The page's errors since it loaded, one line each (uncaught errors, rejected
   * promises, what didn't load or the sandbox blocked); `[]` again when it reloads.
   */
  onPageErrors?: (errors: string[]) => void;
  /** Optional externally provided theme snapshot (defaults to live Deus theme). */
  themeOverride?: ArtifactThemeSnapshot;
}

const PROTOCOL_READY_TIMEOUT_MS = 3_000;

type ProtocolRegistration =
  | { kind: "pending" }
  | { kind: "protocol"; url: string }
  | { kind: "srcdoc" };

type FrameTarget =
  | { kind: "pending" }
  | {
      kind: "protocol";
      url: string;
      sandbox: typeof ARTIFACT_FRAME_SANDBOX;
      renderKey: string;
    }
  | {
      kind: "srcdoc";
      srcDoc: string;
      sandbox: "" | typeof ARTIFACT_FRAME_SANDBOX;
      renderKey: string;
    };

function hashContent(value: string): string {
  // Fast non-cryptographic FNV-1a 32-bit hash for detecting same-length HTML edits.
  let hash = 0x811c9dc5;
  for (let i = 0; i < value.length; i += 1) {
    hash ^= value.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(36);
}

function sanitizePageId(pageKey: string, instanceId: string): string {
  const prefix = pageKey
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 46)
    .replace(/-+$/g, "");
  const suffix = instanceId
    .toLowerCase()
    .replace(/[^a-z0-9]/g, "")
    .slice(0, 16);
  const combined = prefix && suffix ? `${prefix}-${suffix}` : prefix || suffix;
  return combined.replace(/^-+|-+$/g, "") || "artifact";
}

function isEditableElement(el: Element | null): boolean {
  if (!el) return false;
  return (
    el instanceof HTMLInputElement ||
    el instanceof HTMLTextAreaElement ||
    (el instanceof HTMLElement && el.isContentEditable)
  );
}

/**
 * Single HTML sandbox renderer across Deus Machine:
 * - Desktop (Electron): OS-process-isolated `deus-artifact://<pageId>/<v>` frame
 * - Hosted Web / Mobile / `offlineOnly` / `disableScripts`: double-sandboxed
 *   `srcDoc` shell carrying `frame-src 'none'` to block self-navigation with zero
 *   external leaks.
 *
 * Syncs live Deus theme changes via `postMessage` without reloading interactive
 * frames, fades out a calm loading veil once ready, and forwards keyboard shortcuts.
 */
export function ArtifactFrame({
  html,
  title,
  pageKey,
  version = 1,
  className,
  style,
  thumbnail = false,
  disableScripts = false,
  offlineOnly = false,
  scaled = false,
  interactive = true,
  autoFocusFrame = false,
  onShortcutKey,
  onFrameLoad,
  onPageErrors,
  themeOverride,
}: ArtifactFrameProps) {
  const liveTheme = useArtifactTheme();
  const theme = themeOverride ?? liveTheme;
  const frameRef = useRef<HTMLIFrameElement | null>(null);
  const didAutoFocusRef = useRef(false);
  const instanceId = useId();
  const pageId = useMemo(() => sanitizePageId(pageKey, instanceId), [pageKey, instanceId]);

  // Freeze initial theme for interactive documents so light/dark switches update
  // via postMessage without resetting JS state; scriptless thumbnails rebuild instead.
  const [initialTheme] = useState<ArtifactThemeSnapshot>(theme);
  const themeForDocument = disableScripts ? theme : initialTheme;
  const forceSrcDoc = disableScripts || offlineOnly;

  const [registration, setRegistration] = useState<ProtocolRegistration>({ kind: "pending" });
  const [loadedKey, setLoadedKey] = useState<string | null>(null);
  const [readyKey, setReadyKey] = useState<string | null>(null);
  const [fallbackUrl, setFallbackUrl] = useState<string | null>(null);
  const revisionRef = useRef(0);

  // `forSrcDoc: false` omits the outer srcDoc iframe wrapper so `title` is unused here;
  // excluding `title` prevents transient title updates from triggering a releasePage/setPage race.
  const preparedForProtocol = useMemo(
    () =>
      forceSrcDoc
        ? ""
        : buildPreparedArtifactHtml({
            html,
            title: "",
            theme: initialTheme,
            interactive,
            thumbnail,
            disableScripts: false,
            offlineOnly: false,
            forSrcDoc: false,
          }),
    [forceSrcDoc, html, initialTheme, interactive, thumbnail]
  );

  useEffect(() => {
    if (forceSrcDoc) return;
    let cancelled = false;
    revisionRef.current += 1;
    const rev = `${version}${revisionRef.current}`;

    void native.artifacts.setPage(pageId, rev, preparedForProtocol).then((url) => {
      if (cancelled) {
        if (url) void native.artifacts.releasePage(pageId, rev);
        return;
      }
      setRegistration(url ? { kind: "protocol", url } : { kind: "srcdoc" });
    });

    return () => {
      cancelled = true;
      void native.artifacts.releasePage(pageId, rev);
    };
  }, [forceSrcDoc, pageId, version, preparedForProtocol]);

  const contentSignature = useMemo(() => hashContent(html), [html]);

  const target: FrameTarget = useMemo(() => {
    if (!forceSrcDoc && registration.kind === "pending") {
      return { kind: "pending" };
    }
    if (!forceSrcDoc && registration.kind === "protocol" && fallbackUrl !== registration.url) {
      return {
        kind: "protocol",
        url: registration.url,
        sandbox: ARTIFACT_FRAME_SANDBOX,
        renderKey: `protocol:${version}:${registration.url}`,
      };
    }
    const srcDoc = buildPreparedArtifactHtml({
      html,
      title,
      theme: themeForDocument,
      interactive,
      thumbnail,
      disableScripts,
      offlineOnly,
      forSrcDoc: true,
    });
    return {
      kind: "srcdoc",
      srcDoc,
      sandbox: disableScripts ? "" : ARTIFACT_FRAME_SANDBOX,
      renderKey: `srcdoc:${version}:${disableScripts ? theme.colorScheme : ""}:${offlineOnly ? "off" : "std"}:${contentSignature}`,
    };
  }, [
    contentSignature,
    disableScripts,
    fallbackUrl,
    forceSrcDoc,
    html,
    interactive,
    offlineOnly,
    registration,
    theme.colorScheme,
    themeForDocument,
    thumbnail,
    title,
    version,
  ]);

  const isLoaded =
    target.kind === "protocol"
      ? readyKey === target.renderKey
      : target.kind === "srcdoc" && loadedKey === target.renderKey;

  const onPageErrorsRef = useRef(onPageErrors);
  useEffect(() => {
    onPageErrorsRef.current = onPageErrors;
  }, [onPageErrors]);

  // The errors are the shown document's (a new key remounts the iframe): they
  // go with it, on a new key, a pending one or the frame unmounting.
  const renderKey = target.kind === "pending" ? null : target.renderKey;
  useEffect(() => {
    if (renderKey === null) return;
    const errors: string[] = [];
    const handleMessage = (event: MessageEvent) => {
      if (event.source !== frameRef.current?.contentWindow) return;
      const data = event.data as Record<string, unknown> | null;
      if (data?.type !== ARTIFACT_ERROR_EVENT || typeof data.message !== "string") return;
      const message = data.message.slice(0, MAX_ARTIFACT_PAGE_ERROR_CHARS);
      if (errors.includes(message) || errors.length >= MAX_ARTIFACT_PAGE_ERRORS) return;
      errors.push(message);
      onPageErrorsRef.current?.([...errors]);
    };
    window.addEventListener("message", handleMessage);
    return () => {
      window.removeEventListener("message", handleMessage);
      if (errors.length > 0) onPageErrorsRef.current?.([]);
    };
  }, [renderKey]);

  const syncTheme = useCallback(() => {
    if (disableScripts) return;
    const win = frameRef.current?.contentWindow;
    if (!win) return;
    win.postMessage(
      {
        type: ARTIFACT_THEME_EVENT,
        colorScheme: theme.colorScheme,
        variables: theme.variables,
      },
      "*"
    );
    // Notify legacy board HTML artifacts listening for `deus:theme`.
    win.postMessage({ type: "deus:theme", theme: theme.colorScheme }, "*");
  }, [disableScripts, theme]);

  const syncThemeRef = useRef(syncTheme);
  useEffect(() => {
    syncThemeRef.current = syncTheme;
  }, [syncTheme]);

  // Wait for `/page` (not the redirect stub's `onLoad`) to signal readiness on
  // `deus-artifact://` frames; if it never arrives, fall back to sandboxed `srcDoc`
  // so a blocked `/page` never leaves a blank black preview.
  const protocolUrl = target.kind === "protocol" ? target.url : null;
  const protocolRenderKey = target.kind === "protocol" ? target.renderKey : null;
  useLayoutEffect(() => {
    if (!protocolUrl || !protocolRenderKey) return;
    let settled = false;
    const handleReady = (event: MessageEvent) => {
      if (event.source !== frameRef.current?.contentWindow) return;
      const data = event.data as Record<string, unknown> | null;
      if (data?.type !== ARTIFACT_READY_EVENT) return;
      settled = true;
      window.clearTimeout(timer);
      setReadyKey(protocolRenderKey);
      syncThemeRef.current();
    };
    window.addEventListener("message", handleReady);
    const timer = window.setTimeout(() => {
      if (!settled) {
        console.warn(
          `[artifacts] ${protocolUrl} did not report ready within ${PROTOCOL_READY_TIMEOUT_MS}ms; falling back to sandboxed srcDoc`
        );
        setFallbackUrl(protocolUrl);
      }
    }, PROTOCOL_READY_TIMEOUT_MS);
    return () => {
      window.removeEventListener("message", handleReady);
      window.clearTimeout(timer);
    };
  }, [protocolRenderKey, protocolUrl]);

  useEffect(() => {
    syncTheme();
  }, [syncTheme]);

  useEffect(() => {
    if (!onShortcutKey || thumbnail) return;
    const handleMessage = (event: MessageEvent) => {
      if (event.source !== frameRef.current?.contentWindow) return;
      const data = event.data as Record<string, unknown> | null;
      if (!data || data.type !== ARTIFACT_KEY_EVENT || typeof data.key !== "string") return;
      onShortcutKey({
        key: data.key,
        metaKey: Boolean(data.metaKey),
        ctrlKey: Boolean(data.ctrlKey),
        shiftKey: Boolean(data.shiftKey),
        altKey: Boolean(data.altKey),
      });
    };
    window.addEventListener("message", handleMessage);
    return () => window.removeEventListener("message", handleMessage);
  }, [onShortcutKey, thumbnail]);

  const handleLoad = useCallback(() => {
    if (target.kind !== "pending") {
      setLoadedKey(target.renderKey);
    }
    syncTheme();
    const frame = frameRef.current;
    if (!frame) return;
    onFrameLoad?.(frame);
    if (
      autoFocusFrame &&
      interactive &&
      !thumbnail &&
      !didAutoFocusRef.current &&
      !isEditableElement(document.activeElement)
    ) {
      didAutoFocusRef.current = true;
      frame.focus();
    }
  }, [autoFocusFrame, interactive, onFrameLoad, syncTheme, target, thumbnail]);

  const nonInteractive = thumbnail || !interactive;

  return (
    <div
      className={cn(
        "bg-background relative h-full w-full overflow-hidden",
        nonInteractive && "pointer-events-none select-none",
        className
      )}
      style={style}
    >
      {target.kind !== "pending" && (
        <iframe
          key={target.renderKey}
          ref={(node) => {
            frameRef.current = node;
          }}
          title={title}
          sandbox={target.sandbox}
          referrerPolicy="no-referrer"
          src={target.kind === "protocol" ? target.url : undefined}
          srcDoc={target.kind === "srcdoc" ? target.srcDoc : undefined}
          onLoad={handleLoad}
          tabIndex={nonInteractive ? -1 : undefined}
          aria-hidden={thumbnail ? true : undefined}
          scrolling={nonInteractive ? "no" : undefined}
          className={cn(
            "bg-background absolute top-0 left-0 border-0",
            scaled
              ? thumbnail
                ? "h-[200%] w-[200%] origin-top-left scale-50"
                : "h-[125%] w-[125%] origin-top-left scale-[0.8]"
              : "h-full w-full",
            nonInteractive && "pointer-events-none select-none"
          )}
        />
      )}

      {!isLoaded && (
        <div
          role="status"
          aria-label="Loading artifact preview"
          className="bg-background/95 text-muted-foreground tempo-moderate pointer-events-none absolute inset-0 flex items-center justify-center transition-opacity"
        >
          <Loader2 className="h-4 w-4 animate-spin opacity-60" />
        </div>
      )}
    </div>
  );
}
