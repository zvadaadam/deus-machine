/**
 * Process-isolated `deus-artifact://` protocol and region capture IPC.
 *
 * Security model (two-step process-isolated artifact protocol):
 * 1. The renderer mounts an iframe at `deus-artifact://<pageId>/<version>` with
 *    `sandbox="allow-scripts"`.
 * 2. That URL returns a tiny stub page whose sole job is
 *    `location.replace(location.href + "/page")`. Because the scheme is a
 *    standard privileged scheme distinct from the app origin, Chromium places
 *    the subframe in its own sandboxed renderer process.
 * 3. `webRequest.onBeforeRequest` allows `deus-artifact://<pageId>/<version>/page`
 *    ONLY when:
 *      - `resourceType === "subFrame"`
 *      - `frame.parent` is the app window's origin
 *      - the navigation is the stub jumping to its own `/page`
 *      - `frame.processId !== topFrame(frame).processId` (verified separate OS process!)
 * 4. `will-frame-navigate` blocks every other navigation inside an artifact frame.
 */

import { ipcMain, protocol, session, type WebContents, type WebFrameMain } from "electron";
import {
  ARTIFACT_PAGE_PATH_SUFFIX,
  ARTIFACT_SANDBOX_POLICY,
  ARTIFACT_SCHEME,
  ARTIFACT_HTML_MAX_BYTES,
  artifactContentSecurityPolicy,
  artifactPermissionsPolicy,
  withArtifactLibrary,
} from "../../../shared/artifacts";
import { originOf } from "./app-protocol";

export const ARTIFACT_PRIVILEGED_SCHEME = {
  scheme: ARTIFACT_SCHEME,
  privileges: {
    standard: true,
    secure: true,
  },
} as const;

const MAX_REGISTERED_PAGES = 64;
const MAX_STORED_HTML_BYTES = ARTIFACT_HTML_MAX_BYTES + 2 * 1024 * 1024;
const VALID_PAGE_ID = /^[a-z0-9][a-z0-9_-]{0,95}$/i;
const VALID_VERSION = /^[0-9]{1,8}$/;

const STUB_HTML =
  '<!doctype html><meta charset="utf-8"><script>location.replace(location.href + "/page")</script>';

const STUB_HEADERS: Record<string, string> = {
  "Content-Type": "text/html; charset=utf-8",
  "Content-Security-Policy": "default-src 'none'; script-src 'unsafe-inline'",
  "Referrer-Policy": "no-referrer",
  "X-Content-Type-Options": "nosniff",
  "Cache-Control": "no-store",
};

// Do NOT send `Origin-Agent-Cluster: ?1` on custom `deus-artifact://` responses:
// Chromium hits a fatal main-process CHECK (`SIGTRAP`) when OAC is requested on
// non-HTTP(S) custom schemes. Each artifact already runs in its own OS renderer
// process (distinct `deus-artifact://<pageId>` host, verified in onBeforeRequest)
// with an opaque `"null"` origin enforced by `sandbox allow-scripts`.
const PAGE_HEADERS: Record<string, string> = {
  "Content-Type": "text/html; charset=utf-8",
  "Content-Security-Policy": artifactContentSecurityPolicy(ARTIFACT_SANDBOX_POLICY),
  "Permissions-Policy": artifactPermissionsPolicy(ARTIFACT_SANDBOX_POLICY),
  "Referrer-Policy": "no-referrer",
  "X-Content-Type-Options": "nosniff",
  "Cache-Control": "no-store",
};

export interface ParsedArtifactUrl {
  pageId: string;
  version: string;
  isPage: boolean;
  key: string;
  stubUrl: string;
  pageUrl: string;
}

export function parseArtifactUrl(rawUrl: string): ParsedArtifactUrl | null {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return null;
  }
  if (parsed.protocol !== `${ARTIFACT_SCHEME}:`) return null;
  const pageId = parsed.hostname;
  if (!VALID_PAGE_ID.test(pageId)) return null;

  const segments = parsed.pathname.split("/").filter(Boolean);
  if (segments.length === 1 && VALID_VERSION.test(segments[0])) {
    const version = segments[0];
    const stubUrl = `${ARTIFACT_SCHEME}://${pageId}/${version}`;
    return {
      pageId,
      version,
      isPage: false,
      key: `${pageId}/${version}`,
      stubUrl,
      pageUrl: `${stubUrl}${ARTIFACT_PAGE_PATH_SUFFIX}`,
    };
  }
  if (
    segments.length === 2 &&
    VALID_VERSION.test(segments[0]) &&
    `/${segments[1]}` === ARTIFACT_PAGE_PATH_SUFFIX
  ) {
    const version = segments[0];
    const stubUrl = `${ARTIFACT_SCHEME}://${pageId}/${version}`;
    return {
      pageId,
      version,
      isPage: true,
      key: `${pageId}/${version}`,
      stubUrl,
      pageUrl: `${stubUrl}${ARTIFACT_PAGE_PATH_SUFFIX}`,
    };
  }
  return null;
}

export class ArtifactPages {
  private readonly pages = new Map<string, string>();

  set(pageId: string, version: string | number, html: string): string {
    const normalizedPageId = String(pageId).toLowerCase();
    const normalizedVersion = String(version);
    if (!VALID_PAGE_ID.test(normalizedPageId) || !VALID_VERSION.test(normalizedVersion)) {
      throw new Error(
        "Deus couldn't open this version of the artifact. Try reopening it from the chat."
      );
    }
    if (Buffer.byteLength(html, "utf8") > MAX_STORED_HTML_BYTES) {
      throw new Error("This artifact is too large to open. Ask the agent to make it smaller.");
    }

    const key = `${normalizedPageId}/${normalizedVersion}`;
    // Refresh insertion order for LRU eviction.
    this.pages.delete(key);
    this.pages.set(key, html);
    while (this.pages.size > MAX_REGISTERED_PAGES) {
      const oldest = this.pages.keys().next().value;
      if (oldest === undefined) break;
      this.pages.delete(oldest);
    }
    return `${ARTIFACT_SCHEME}://${normalizedPageId}/${normalizedVersion}`;
  }

  release(pageId: string, version: string | number): void {
    const key = `${String(pageId).toLowerCase()}/${String(version)}`;
    this.pages.delete(key);
  }

  has(pageId: string, version: string | number): boolean {
    return this.pages.has(`${String(pageId).toLowerCase()}/${String(version)}`);
  }

  clear(): void {
    this.pages.clear();
  }

  respond(requestUrl: string): Response {
    const parsed = parseArtifactUrl(requestUrl);
    if (!parsed) {
      return new Response("Invalid artifact URL", { status: 400 });
    }
    const html = this.pages.get(parsed.key);
    if (html === undefined) {
      return new Response("Artifact page not found", { status: 404 });
    }
    if (!parsed.isPage) {
      return new Response(STUB_HTML, { status: 200, headers: STUB_HEADERS });
    }
    return new Response(withArtifactLibrary(html), { status: 200, headers: PAGE_HEADERS });
  }
}

export interface ArtifactFrameLike {
  url: string;
  processId: number;
  parent: ArtifactFrameLike | null;
}

function topFrame(frame: ArtifactFrameLike): ArtifactFrameLike {
  let current = frame;
  while (current.parent) {
    current = current.parent;
  }
  return current;
}

export type ArtifactRequestRejection =
  | "invalid-url"
  | "resource-type"
  | "missing-frame"
  | "parent-origin"
  | "stub-url"
  | "same-process"
  | "disposed-frame";

export type ArtifactRequestDecision =
  | { allowed: true }
  | { allowed: false; reason: ArtifactRequestRejection };

export function checkArtifactRequest(input: {
  url: string;
  resourceType?: string;
  frame?: ArtifactFrameLike | null;
  appOrigin: string;
  requireSeparateProcess?: boolean;
}): ArtifactRequestDecision {
  const { url, resourceType, frame, appOrigin, requireSeparateProcess = true } = input;
  const parsed = parseArtifactUrl(url);
  if (!parsed) return { allowed: false, reason: "invalid-url" };
  if (resourceType !== "subFrame") return { allowed: false, reason: "resource-type" };
  if (!frame || !frame.parent) return { allowed: false, reason: "missing-frame" };
  if (originOf(frame.parent.url) !== appOrigin) return { allowed: false, reason: "parent-origin" };

  if (!parsed.isPage) {
    return { allowed: true };
  }

  // `/page` must only be reached by the stub jumping to its own `/page` URL.
  if (frame.url !== parsed.stubUrl) {
    return { allowed: false, reason: "stub-url" };
  }

  // Enforce OS-level renderer process isolation from the main app page.
  if (requireSeparateProcess) {
    const root = topFrame(frame);
    if (frame.processId === root.processId) {
      return { allowed: false, reason: "same-process" };
    }
  }

  return { allowed: true };
}

export function isArtifactRequestAllowed(input: {
  url: string;
  resourceType?: string;
  frame?: ArtifactFrameLike | null;
  appOrigin: string;
  requireSeparateProcess?: boolean;
}): boolean {
  return checkArtifactRequest(input).allowed;
}

export function isArtifactFrameNavigationAllowed(input: {
  frameUrl: string;
  targetUrl: string;
}): boolean {
  const from = parseArtifactUrl(input.frameUrl);
  const to = parseArtifactUrl(input.targetUrl);
  // Not an artifact frame — do not interfere.
  if (!from) return true;
  // Allow only stub -> its own /page.
  if (!from.isPage && to && to.isPage && to.key === from.key) {
    return true;
  }
  return false;
}

export function registerArtifactProtocol(pages: ArtifactPages): void {
  protocol.handle(ARTIFACT_SCHEME, (request) => pages.respond(request.url));
}

export function guardArtifactRequests(
  appOrigin: string,
  onReject?: (info: { url: string; reason: ArtifactRequestRejection }) => void
): void {
  session.defaultSession.webRequest?.onBeforeRequest(
    { urls: [`${ARTIFACT_SCHEME}://*/*`] },
    (details, callback) => {
      let decision: ArtifactRequestDecision;
      try {
        decision = checkArtifactRequest({
          url: details.url,
          resourceType: details.resourceType,
          frame: details.frame as ArtifactFrameLike | null | undefined,
          appOrigin,
        });
      } catch {
        // Detached/disposed WebFrameMain getters can throw mid-navigation; fail closed.
        decision = { allowed: false, reason: "disposed-frame" };
      }
      if (!decision.allowed) {
        onReject?.({ url: details.url, reason: decision.reason });
      }
      callback({ cancel: !decision.allowed });
    }
  );
}

export function guardArtifactFrames(webContents: WebContents): void {
  webContents.on("will-frame-navigate", (details) => {
    let frameUrl = "";
    try {
      const frame = details.frame as WebFrameMain | null | undefined;
      frameUrl = frame?.url ?? "";
    } catch {
      if (parseArtifactUrl(details.url)) {
        details.preventDefault();
      }
      return;
    }
    if (!isArtifactFrameNavigationAllowed({ frameUrl, targetUrl: details.url })) {
      details.preventDefault();
    }
  });
}

interface SetPageArgs {
  pageId?: unknown;
  version?: unknown;
  html?: unknown;
}

interface ReleasePageArgs {
  pageId?: unknown;
  version?: unknown;
}

interface CaptureRegionArgs {
  x?: unknown;
  y?: unknown;
  width?: unknown;
  height?: unknown;
}

export function registerArtifactIpcHandlers(pages: ArtifactPages): void {
  ipcMain.handle("artifact_set_page", (_event, args: SetPageArgs) => {
    if (
      typeof args?.pageId !== "string" ||
      (typeof args?.version !== "string" && typeof args?.version !== "number") ||
      typeof args?.html !== "string"
    ) {
      throw new Error("This artifact is incomplete. Ask the agent to recreate it.");
    }
    const url = pages.set(args.pageId, args.version, args.html);
    return { url };
  });

  ipcMain.handle("artifact_release_page", (_event, args: ReleasePageArgs) => {
    if (
      typeof args?.pageId !== "string" ||
      (typeof args?.version !== "string" && typeof args?.version !== "number")
    ) {
      return { released: false };
    }
    pages.release(args.pageId, args.version);
    return { released: true };
  });

  ipcMain.handle("artifact_capture_region", async (event, args: CaptureRegionArgs) => {
    const x = Number(args?.x);
    const y = Number(args?.y);
    const width = Number(args?.width);
    const height = Number(args?.height);
    if (
      !Number.isFinite(x) ||
      !Number.isFinite(y) ||
      !Number.isFinite(width) ||
      !Number.isFinite(height) ||
      width < 1 ||
      height < 1
    ) {
      throw new Error(
        "Deus couldn't capture that area. Select an area inside the artifact and try again."
      );
    }
    const rect = {
      x: Math.max(0, Math.round(x)),
      y: Math.max(0, Math.round(y)),
      width: Math.max(1, Math.round(width)),
      height: Math.max(1, Math.round(height)),
    };
    const image = await event.sender.capturePage(rect);
    const size = image.getSize();
    return {
      dataUrl: image.toDataURL(),
      width: size.width,
      height: size.height,
    };
  });
}
