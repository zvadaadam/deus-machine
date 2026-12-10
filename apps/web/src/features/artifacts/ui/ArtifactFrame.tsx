import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
} from "react";
import { Loader2 } from "lucide-react";
import {
  ARTIFACT_ANNOTATION_REPLY,
  ARTIFACT_ANNOTATION_REQUEST,
  ARTIFACT_FRAME_SANDBOX,
  ARTIFACT_KEY_EVENT,
  ARTIFACT_SANDBOX_POLICY,
  ARTIFACT_THEME_EVENT,
  artifactContentSecurityPolicy,
  insertAtHeadStart,
  withArtifactLibrary,
  withArtifactPreviewBridges,
  withArtifactTheme,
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
   * Renders the iframe at 200% × 200% and scales it down to 50% (matching
   * Conductor's `scale-50` preview cards) so desktop layouts fill cards edge-to-edge
   * cleanly without ResizeObserver layout jitter.
   */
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
  /** Optional externally provided theme snapshot (defaults to live Deus theme). */
  themeOverride?: ArtifactThemeSnapshot;
}

function hashContent(value: string): string {
  // Fast non-cryptographic FNV-1a 32-bit hash for detecting same-length HTML edits.
  let hash = 0x811c9dc5;
  for (let i = 0; i < value.length; i += 1) {
    hash ^= value.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(36);
}

function escapeHtmlAttr(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;");
}

const SRC_DOC_HOST_BRIDGE_SCRIPT =
  `<script>(function(){` +
  `var frame=document.getElementById("deus-artifact");` +
  `var pendingTheme=null;` +
  `var pendingLegacyTheme=null;` +
  `function flush(){` +
  `if(!frame||!frame.contentWindow)return;` +
  `if(pendingTheme)frame.contentWindow.postMessage(pendingTheme,"*");` +
  `if(pendingLegacyTheme)frame.contentWindow.postMessage(pendingLegacyTheme,"*");` +
  `}` +
  `if(frame)frame.addEventListener("load",flush);` +
  `window.addEventListener("focus",function(){if(frame&&frame.contentWindow){try{frame.focus();}catch{}}});` +
  `window.addEventListener("keydown",function(e){` +
  `window.parent.postMessage({type:${JSON.stringify(ARTIFACT_KEY_EVENT)},key:e.key,code:e.code,shiftKey:e.shiftKey,metaKey:e.metaKey,ctrlKey:e.ctrlKey,altKey:e.altKey,repeat:e.repeat},"*");` +
  `},true);` +
  `window.addEventListener("message",function(e){` +
  `var d=e&&e.data;` +
  `if(!d||typeof d!=="object")return;` +
  `if(e.source===window.parent){` +
  `if(d.type===${JSON.stringify(ARTIFACT_THEME_EVENT)}){pendingTheme=d;if(frame&&frame.contentWindow)frame.contentWindow.postMessage(d,"*");}` +
  `else if(d.type==="deus:theme"){pendingLegacyTheme=d;if(frame&&frame.contentWindow)frame.contentWindow.postMessage(d,"*");}` +
  `else if(d.type===${JSON.stringify(ARTIFACT_ANNOTATION_REQUEST)}){if(frame&&frame.contentWindow)frame.contentWindow.postMessage(d,"*");}` +
  `}else if(frame&&e.source===frame.contentWindow){` +
  `if(d.type===${JSON.stringify(ARTIFACT_KEY_EVENT)}||d.type===${JSON.stringify(ARTIFACT_ANNOTATION_REPLY)}){window.parent.postMessage(d,"*");}` +
  `}` +
  `});` +
  `})();</script>`;

/**
 * Wraps a `srcDoc` artifact in an outer `frame-src 'none'` srcDoc shell so
 * self-navigation (`location.replace`, links) is blocked at the browser CSP
 * boundary on Hosted Web / Mobile while relaying theme, keyboard, and
 * annotation `postMessage` frames transparently.
 */
function buildArtifactSrcDocHost(input: {
  innerHtml: string;
  title: string;
  disableScripts: boolean;
  csp: string;
}): string {
  const sandboxAttr = input.disableScripts ? "" : ARTIFACT_FRAME_SANDBOX;
  return (
    `<!DOCTYPE html><html><head>` +
    `<meta http-equiv="Content-Security-Policy" content="${escapeHtmlAttr(input.csp)}">` +
    `<style>html,body,iframe{margin:0;padding:0;width:100%;height:100%;border:0;overflow:hidden;display:block;}</style>` +
    `</head><body>` +
    `<iframe id="deus-artifact" title="${escapeHtmlAttr(input.title)}" sandbox="${sandboxAttr}" referrerpolicy="no-referrer" srcdoc="${escapeHtmlAttr(input.innerHtml)}"></iframe>` +
    (input.disableScripts ? "" : SRC_DOC_HOST_BRIDGE_SCRIPT) +
    `</body></html>`
  );
}

function sanitizePageId(raw: string): string {
  const cleaned = raw
    .toLowerCase()
    .replace(/[^a-z0-9_-]/g, "-")
    .replace(/^-+/, "")
    .slice(0, 72);
  return cleaned || "artifact";
}

function isEditableElement(el: Element | null): boolean {
  if (!el) return false;
  return (
    el instanceof HTMLInputElement ||
    el instanceof HTMLTextAreaElement ||
    (el instanceof HTMLElement && el.isContentEditable)
  );
}

function buildPreparedHtml(input: {
  html: string;
  title: string;
  theme: ArtifactThemeSnapshot;
  interactive: boolean;
  thumbnail: boolean;
  disableScripts: boolean;
  forSrcDoc: boolean;
}): string {
  const themed = withArtifactTheme({
    html: input.html,
    theme: input.theme,
    includeFonts: !input.disableScripts,
    thumbnail: input.thumbnail,
  });

  if (!input.forSrcDoc) {
    // Electron `deus-artifact://` protocol adds `withArtifactLibrary` and HTTP CSP headers.
    return withArtifactPreviewBridges(themed, {
      interactive: input.interactive && !input.thumbnail,
    });
  }

  // Hosted Web / Mobile fallback & scriptless thumbnails: double-sandboxed srcDoc
  // carrying `frame-src 'none'` on the outer host and strict meta CSP first in `<head>`.
  const csp = artifactContentSecurityPolicy(ARTIFACT_SANDBOX_POLICY, { forMetaTag: true });
  const metaCsp = `<meta http-equiv="Content-Security-Policy" content="${escapeHtmlAttr(csp)}">`;
  const innerBody = input.disableScripts
    ? themed
    : withArtifactLibrary(
        withArtifactPreviewBridges(themed, {
          interactive: input.interactive && !input.thumbnail,
        })
      );
  const innerHtml = insertAtHeadStart({ html: innerBody, snippet: metaCsp });
  return buildArtifactSrcDocHost({
    innerHtml,
    title: input.title,
    disableScripts: input.disableScripts,
    csp,
  });
}

/**
 * Renders an interactive HTML artifact inside:
 * - Desktop (Electron): OS-process-isolated `deus-artifact://<pageId>/<v>` frame
 * - Hosted Web / Mobile: opaque-origin `sandbox="allow-scripts"` `srcDoc` with strict meta CSP
 *
 * Syncs live Deus theme changes via `postMessage` without reloading the frame,
 * fades out a calm loading veil once ready, and forwards keyboard shortcuts.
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
  scaled = false,
  interactive = true,
  autoFocusFrame = false,
  onShortcutKey,
  onFrameLoad,
  themeOverride,
}: ArtifactFrameProps) {
  const liveTheme = useArtifactTheme();
  const theme = themeOverride ?? liveTheme;
  const frameRef = useRef<HTMLIFrameElement | null>(null);
  const didAutoFocusRef = useRef(false);
  const instanceId = useId();
  const pageId = useMemo(
    () => sanitizePageId(`${pageKey}-${instanceId.replace(/[^a-z0-9]/gi, "")}`),
    [pageKey, instanceId]
  );

  // Freeze the initial theme baked into interactive documents so toggling light/dark
  // updates the live iframe via postMessage instead of tearing down state.
  // Scriptless thumbnails rebuild on theme change since they cannot receive postMessage.
  const [initialTheme] = useState<ArtifactThemeSnapshot>(theme);
  const themeForDocument = disableScripts ? theme : initialTheme;
  const [protocolSrc, setProtocolSrc] = useState<string | null>(null);
  const [mode, setMode] = useState<"pending" | "protocol" | "srcdoc">("pending");
  const effectiveMode = disableScripts ? "srcdoc" : mode;
  const [loadedKey, setLoadedKey] = useState<string | null>(null);
  const revisionRef = useRef(0);

  const preparedForProtocol = useMemo(
    () =>
      disableScripts
        ? ""
        : buildPreparedHtml({
            html,
            title,
            theme: initialTheme,
            interactive,
            thumbnail,
            disableScripts: false,
            forSrcDoc: false,
          }),
    [disableScripts, html, initialTheme, interactive, thumbnail, title]
  );

  const preparedForSrcDoc = useMemo(
    () =>
      effectiveMode === "srcdoc"
        ? buildPreparedHtml({
            html,
            title,
            theme: themeForDocument,
            interactive,
            thumbnail,
            disableScripts,
            forSrcDoc: true,
          })
        : "",
    [disableScripts, effectiveMode, html, interactive, themeForDocument, thumbnail, title]
  );

  const contentSignature = useMemo(() => hashContent(html), [html]);
  const renderKey = `${effectiveMode}:${version}:${disableScripts ? theme.colorScheme : ""}:${protocolSrc ?? contentSignature}`;
  const isLoaded = loadedKey === renderKey;

  useEffect(() => {
    if (disableScripts) return;
    let cancelled = false;
    revisionRef.current += 1;
    const rev = `${version}${revisionRef.current}`;

    void native.artifacts.setPage(pageId, rev, preparedForProtocol).then((url) => {
      if (cancelled) {
        if (url) void native.artifacts.releasePage(pageId, rev);
        return;
      }
      if (url) {
        setProtocolSrc(url);
        setMode("protocol");
      } else {
        setProtocolSrc(null);
        setMode("srcdoc");
      }
    });

    return () => {
      cancelled = true;
      void native.artifacts.releasePage(pageId, rev);
    };
  }, [disableScripts, pageId, version, preparedForProtocol]);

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
    setLoadedKey(renderKey);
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
  }, [autoFocusFrame, interactive, onFrameLoad, renderKey, syncTheme, thumbnail]);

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
      {effectiveMode !== "pending" && (
        <iframe
          ref={(node) => {
            frameRef.current = node;
          }}
          title={title}
          sandbox={disableScripts ? "" : ARTIFACT_FRAME_SANDBOX}
          referrerPolicy="no-referrer"
          src={effectiveMode === "protocol" && protocolSrc ? protocolSrc : undefined}
          srcDoc={effectiveMode === "srcdoc" ? preparedForSrcDoc : undefined}
          onLoad={handleLoad}
          tabIndex={nonInteractive ? -1 : undefined}
          aria-hidden={thumbnail ? true : undefined}
          scrolling={nonInteractive ? "no" : undefined}
          className={cn(
            "bg-background absolute top-0 left-0 border-0",
            scaled ? "h-[200%] w-[200%] origin-top-left scale-50" : "h-full w-full",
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
