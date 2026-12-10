// Wire contract between the Mac backend's preview tunnel and apps/preview-relay (PreviewDO).
// Kept completely separate from shared/types/relay.ts so preview traffic and deploys
// never interfere with RelayDO's q: control/chat sessions.

export const PREVIEW_PROTOCOL = "deus.preview.v1";

/** Default suffix when none is configured; override via DEUS_PREVIEW_HOST_SUFFIX / PREVIEW_HOST_SUFFIX. */
export const DEFAULT_PREVIEW_HOST_SUFFIX = "deuspreview.dev";

/** Hard ceiling for streamed HTTP request bodies (uploads) through the preview tunnel. */
export const MAX_PREVIEW_REQUEST_BODY_BYTES = 32 * 1024 * 1024;

/** Maximum simultaneous forwarded ports per machine (shared between Mac backend and PreviewDO). */
export const MAX_PREVIEW_GRANTS = 32;

/** Maximum display name length carried in `preview_register`. */
export const MAX_PREVIEW_SERVER_NAME_CHARS = 120;

/** Wire limits shared between Mac host sender and PreviewDO validator. */
export const MAX_PREVIEW_HEADERS = 128;
export const MAX_PREVIEW_HEADER_NAME = 128;
export const MAX_PREVIEW_HEADER_VALUE = 16_384;
export const MAX_PREVIEW_ERROR_CHARS = 512;

/** Maximum single WebSocket message size forwarded over a spliced preview WebSocket (16 MiB). */
export const MAX_PREVIEW_WS_MESSAGE_BYTES = 16 * 1024 * 1024;

/** Maximum early frames buffered while a WebSocket dial-back splice completes its handshake. */
export const MAX_PREVIEW_EARLY_WS_FRAMES = 256;

/** Maximum early bytes buffered while a WebSocket dial-back splice completes its handshake (4 MiB). */
export const MAX_PREVIEW_EARLY_WS_BYTES = 4 * 1024 * 1024;

/** Header list tuple preserving duplicate headers such as multiple Set-Cookie values. */
export type HeaderTuple = [string, string];

export interface PreviewPortGrant {
  port: number;
  /** 128-bit lowercase hex capability key bound to this (machineId, port). */
  key: string;
}

/** Strict DNS label format: `<port>-<16-hex-machineId>-<32-hex-key>` (53-55 chars, <= 63). */
const PREVIEW_SUBDOMAIN_RE = /^(\d{1,5})-([0-9a-f]{16})-([0-9a-f]{32})$/;

export interface ParsedPreviewHost {
  port: number;
  machineId: string;
  key: string;
  /** Hostname + optional port without scheme (e.g. `5173-...localhost:8788`). */
  host: string;
}

/**
 * Parse a preview Host header against `hostSuffix` (e.g. `deuspreview.dev` or `localhost`).
 * Returns null if the hostname doesn't match the exact `<port>-<machineId>-<key>.<suffix>` format.
 */
export function parsePreviewHost(
  rawHost: string | null | undefined,
  hostSuffix: string
): ParsedPreviewHost | null {
  if (!rawHost) return null;
  const normalizedSuffix = hostSuffix
    .trim()
    .toLowerCase()
    .replace(/^\.+|\.+$/g, "");
  if (!normalizedSuffix) return null;

  const host = rawHost.trim().toLowerCase();
  // Split off optional `:port` (IPv6 literals can't be preview subdomains anyway).
  const colonIdx = host.indexOf(":");
  let hostname = host;
  if (colonIdx !== -1) {
    hostname = host.slice(0, colonIdx);
    const portSuffix = host.slice(colonIdx + 1);
    const relayPort = Number(portSuffix);
    if (
      !/^\d{1,5}$/.test(portSuffix) ||
      !Number.isInteger(relayPort) ||
      relayPort < 1 ||
      relayPort > 65535 ||
      String(relayPort) !== portSuffix
    ) {
      return null;
    }
  }
  const dotSuffix = `.${normalizedSuffix}`;
  if (!hostname.endsWith(dotSuffix)) return null;

  const label = hostname.slice(0, -dotSuffix.length);
  // Require exactly one subdomain label (no nested dots).
  if (!label || label.includes(".")) return null;

  const match = PREVIEW_SUBDOMAIN_RE.exec(label);
  if (!match) return null;
  const port = Number(match[1]);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  // Reject leading zeros like `03000`.
  if (String(port) !== match[1]) return null;

  return { port, machineId: match[2], key: match[3], host };
}

/** Build the public preview origin for one (port, machineId, key) grant. */
export function buildPreviewOrigin(args: {
  port: number;
  machineId: string;
  key: string;
  hostSuffix: string;
  scheme?: "https" | "http";
  /** Optional explicit port on the preview relay itself (for local loopback testing). */
  relayPort?: number | null;
}): string {
  const scheme = args.scheme ?? "https";
  const suffix = args.hostSuffix
    .trim()
    .toLowerCase()
    .replace(/^\.+|\.+$/g, "");
  const portPart =
    args.relayPort &&
    !(
      (scheme === "https" && args.relayPort === 443) ||
      (scheme === "http" && args.relayPort === 80)
    )
      ? `:${args.relayPort}`
      : "";
  return `${scheme}://${args.port}-${args.machineId}-${args.key}.${suffix}${portPart}`;
}

// ---- Host → PreviewDO JSON frames ----

export type PreviewHostFrame =
  | {
      type: "preview_register";
      grants: PreviewPortGrant[];
      serverName?: string;
    }
  | {
      type: "preview_grants";
      grants: PreviewPortGrant[];
      seq?: number;
    }
  | { type: "preview_ping" }
  | {
      type: "http_head";
      streamId: number;
      status: number;
      headers: HeaderTuple[];
    }
  | {
      type: "http_end";
      streamId: number;
      error?: string;
    }
  | {
      type: "http_req_credit";
      streamId: number;
      bytes: number;
    }
  | {
      type: "ws_dial_failed";
      dialId: string;
      status?: number;
      reason?: string;
    };

// ---- PreviewDO → Host JSON frames ----

export type PreviewRelayFrame =
  | { type: "preview_registered" }
  | { type: "preview_grants_ack"; seq: number }
  | { type: "preview_pong" }
  | {
      type: "http_open";
      streamId: number;
      port: number;
      method: string;
      path: string;
      previewOrigin: string;
      headers: HeaderTuple[];
      hasBody: boolean;
      credit: number;
    }
  | {
      type: "http_req_end";
      streamId: number;
    }
  | {
      type: "http_credit";
      streamId: number;
      bytes: number;
    }
  | {
      type: "http_cancel";
      streamId: number;
    }
  | {
      type: "ws_dial";
      dialId: string;
      dialSecret: string;
      port: number;
      path: string;
      previewOrigin: string;
      headers: HeaderTuple[];
      protocols: string[];
    }
  | { type: "error"; message: string };
