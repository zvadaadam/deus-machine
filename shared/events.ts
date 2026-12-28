/**
 * Two things live here.
 *
 * The desktop's events: what the Electron main process sends the renderer
 * (`native.events.on`), each with its name, schema and payload type. Every
 * `listen()` call in the frontend uses a name from this file, and the main
 * process (apps/desktop/main/) is kept in sync by hand.
 *
 * The cloud payloads: what a cloud workspace's sandbox, device and preview
 * report, as the host passes them on. What a HOST sends a client is not named
 * here: those are the streams declared in `shared/api`.
 */

import { z } from "zod";

// ============================================================================
// Event Name Constants
// ============================================================================

/** Browser guest-page popup requests — main process → renderer.
 *  Fired when a <webview>'s guest page calls window.open() or navigates a
 *  `target="_blank"` link. The main renderer opens a new browser tab so the
 *  flow (OAuth redirects, etc.) stays in-app. */
export const BROWSER_NEW_TAB_REQUESTED = "browser:new-tab-requested" as const;

/** An agent's tabs in the Browser — main process → renderer. A local chat's
 *  `agent-browser` drives real tabs of the window through the desktop's link
 *  (apps/desktop/main/agent-browser-bridge.ts); these ask the window to open
 *  and close them and tell it what the agent is doing. */
export const AGENT_BROWSER_OPEN_TAB = "agent-browser:open-tab" as const;
export const AGENT_BROWSER_CLOSE_TAB = "agent-browser:close-tab" as const;
export const AGENT_BROWSER_LINK_CLOSED = "agent-browser:link-closed" as const;
export const AGENT_BROWSER_TAB_USED = "agent-browser:tab-used" as const;
export const AGENT_BROWSER_POINTER = "agent-browser:pointer" as const;
export const AGENT_BROWSER_PERSON_IN = "agent-browser:person-in" as const;

/** Backend lifecycle — main process → frontend */
export const BACKEND_PORT_CHANGED = "backend:port-changed" as const;

export const WORKSPACE_LINK_AVAILABLE = "workspace-link:available" as const;

// ============================================================================
// Payload Schemas
// ============================================================================

/**
 * Cloud sandbox state, as passed through from the platform's workspace.state
 * events (the `cloudEnvironment` stream). Deliberately lenient — `status` is an open string and
 * unknown fields pass through — so a newer platform can add statuses without
 * breaking older clients; the UI treats unknown statuses as in-flight.
 */
export const CloudEnvStateSchema = z
  .object({
    /** provisioning | running | paused | stopped | error (open set) */
    status: z.string(),
    /** Provisioning step label (e.g. "cloning_repository"). */
    step: z.string().optional(),
    /** Pause/stop/error detail, when the platform sends one. */
    reason: z.string().optional(),
    /** Error detail (status "error" only). */
    errorMessage: z.string().optional(),
    /** running only: the sandbox came back with session state restored. */
    snapshotRestored: z.boolean().optional(),
    /** running only: the sandbox's public host template (`{{port}}` placeholder). */
    sandboxUrlTemplate: z.string().nullable().optional(),
  })
  .loose();
export type CloudEnvState = z.infer<typeof CloudEnvStateSchema>;

export interface CloudEnvEvent {
  workspaceId: string;
  sessionId: string;
  data: CloudEnvState;
}

/** The computer's host template for a workspace — a capability URL template
 *  (`https://{{port}}-<sandbox>.e2b.app`) that changes with every reprovision;
 *  null = the platform reports no sandbox. */
export interface CloudPreviewEvent {
  workspaceId: string;
  sessionId: string;
  template: string | null;
}

/** The backend's identity generation after the account it acts for changed. */
export interface CloudIdentityEvent {
  generation: number;
}

/**
 * Hosted simulator events (`cloudSimulatorEvents`): the platform's simulator.*
 * frames passed through minus their `type`. Same tolerance policy as
 * CloudEnvStateSchema — `status` is an open string and unknown fields pass
 * through, because the platform deploys continuously while desktop builds
 * don't; the UI treats an unknown status as in-flight. `platform` stays a
 * closed enum: the device frame keys off it, and a new
 * platform is a pin bump on both sides, not a silent addition. (The row
 * holds none of this — see the note above.)
 *
 * `data` is the platform payload verbatim: its `sessionId` (when present) is
 * the agnt session id; the top-level `sessionId` is the deus session the
 * frame arrived on. The device belongs to the WORKSPACE — agnt fans its status
 * out to every session — so consumers key on `workspaceId`.
 */
export const CloudSimulatorPlatformSchema = z.enum(["ios", "android"]);
export type CloudSimulatorPlatform = z.infer<typeof CloudSimulatorPlatformSchema>;

export const CloudSimulatorStatusSchema = z
  .object({
    /** starting | ready | stopping | stopped | error (open set) */
    status: z.string(),
    /** Absent only on a backend-synthesized error (no sidecar to name a device). */
    platform: CloudSimulatorPlatformSchema.optional(),
    easSessionIdentifier: z.string().optional(),
    /** Live stream URL — a capability URL; never rides a stopped status. */
    streamUrl: z.string().optional(),
    /** Platform error text (status "error" only). */
    error: z.string().optional(),
    timestamp: z.string().optional(),
  })
  .loose();
export type CloudSimulatorStatus = z.infer<typeof CloudSimulatorStatusSchema>;

export const CloudSimulatorScreenshotSchema = z
  .object({
    platform: CloudSimulatorPlatformSchema.optional(),
    imageBase64: z.string(),
    /** "png" today. */
    format: z.string().optional(),
    timestamp: z.string().optional(),
  })
  .loose();
export type CloudSimulatorScreenshot = z.infer<typeof CloudSimulatorScreenshotSchema>;

export const CloudSimulatorActionResultSchema = z
  .object({
    platform: CloudSimulatorPlatformSchema.optional(),
    /** Device verb (press, fill, scroll, screenshot, …). */
    verb: z.string(),
    args: z.array(z.string()).optional(),
    success: z.boolean(),
    /** Output excerpt (the platform caps it at 2000 chars). */
    output: z.string().optional(),
    error: z.string().optional(),
    timestamp: z.string().optional(),
  })
  .loose();
export type CloudSimulatorActionResult = z.infer<typeof CloudSimulatorActionResultSchema>;

const cloudSimulatorEnvelope = { workspaceId: z.string(), sessionId: z.string() };
export const CloudSimulatorEventSchema = z.discriminatedUnion("kind", [
  z.object({
    ...cloudSimulatorEnvelope,
    kind: z.literal("status"),
    data: CloudSimulatorStatusSchema,
  }),
  z.object({
    ...cloudSimulatorEnvelope,
    kind: z.literal("screenshot"),
    data: CloudSimulatorScreenshotSchema,
  }),
  z.object({
    ...cloudSimulatorEnvelope,
    kind: z.literal("action_result"),
    data: CloudSimulatorActionResultSchema,
  }),
  // Backend-synthesized: the platform's REST read reported no device for the
  // workspace, so every client drops what it held (a device that no longer
  // exists). No platform frame says this — a socket only ever carries a
  // status — hence a kind of its own.
  z.object({
    ...cloudSimulatorEnvelope,
    kind: z.literal("gone"),
    data: z.object({}),
  }),
]);
export type CloudSimulatorEvent = z.infer<typeof CloudSimulatorEventSchema>;
export type CloudSimulatorEventKind = CloudSimulatorEvent["kind"];

const BrowserNewTabRequestedSchema = z.object({
  url: z.string(),
  disposition: z.string().optional(),
  /** The guest webContents that asked — the event is window-wide, and only
   *  the panel owning that webview may act on it. */
  sourceWebContentsId: z.number().optional(),
});
type BrowserNewTabRequestedEvent = z.infer<typeof BrowserNewTabRequestedSchema>;

/** Open a blank tab for this chat in the background, and answer with
 *  `agent_browser_tab_ready` or `agent_browser_tab_failed`. */
const AgentBrowserOpenTabSchema = z.object({
  requestId: z.string(),
  workspaceId: z.string(),
  sessionId: z.string(),
  /** The tab whose page asked for this one (a popup); absent when the agent asked. */
  openerTabId: z.string().optional(),
});
type AgentBrowserOpenTabEvent = z.infer<typeof AgentBrowserOpenTabSchema>;

/** The agent closed this tab or the person pressed inside it. */
const AgentBrowserTabSchema = z.object({ tabId: z.string() });
type AgentBrowserTabEvent = z.infer<typeof AgentBrowserTabSchema>;

/** The chat's last `agent-browser` connection ended. */
const AgentBrowserLinkClosedSchema = z.object({
  workspaceId: z.string(),
  sessionId: z.string(),
});
type AgentBrowserLinkClosedEvent = z.infer<typeof AgentBrowserLinkClosedSchema>;

/** The chat's agent started using a different tab than its last one. */
const AgentBrowserTabUsedSchema = z.object({
  workspaceId: z.string(),
  sessionId: z.string(),
  tabId: z.string(),
});
type AgentBrowserTabUsedEvent = z.infer<typeof AgentBrowserTabUsedSchema>;

/** Where the agent's pointer is in this tab's page, in the page's own CSS
 *  pixels; `pressed` when it clicked there. Only what the window draws. */
const AgentBrowserPointerSchema = z.object({
  tabId: z.string(),
  x: z.number(),
  y: z.number(),
  pressed: z.boolean(),
});
type AgentBrowserPointerEvent = z.infer<typeof AgentBrowserPointerSchema>;

const BackendPortChangedSchema = z.object({
  port: z.number(),
});
type BackendPortChangedEvent = z.infer<typeof BackendPortChangedSchema>;

// ============================================================================
// Runtime Schema Map (event name → Zod schema)
// ============================================================================

/**
 * Maps every known event name to its Zod schema for runtime validation.
 * Used by the typed `listen()` wrapper to validate payloads crossing
 * the IPC boundary — catches payload drift at runtime.
 */
export const AppEventSchemaMap = {
  [BACKEND_PORT_CHANGED]: BackendPortChangedSchema,
  [WORKSPACE_LINK_AVAILABLE]: z.undefined(),
  [BROWSER_NEW_TAB_REQUESTED]: BrowserNewTabRequestedSchema,
  [AGENT_BROWSER_OPEN_TAB]: AgentBrowserOpenTabSchema,
  [AGENT_BROWSER_CLOSE_TAB]: AgentBrowserTabSchema,
  [AGENT_BROWSER_LINK_CLOSED]: AgentBrowserLinkClosedSchema,
  [AGENT_BROWSER_TAB_USED]: AgentBrowserTabUsedSchema,
  [AGENT_BROWSER_POINTER]: AgentBrowserPointerSchema,
  [AGENT_BROWSER_PERSON_IN]: AgentBrowserTabSchema,
} as const satisfies Record<AppEventName, z.ZodTypeAny>;

// ============================================================================
// Type-Safe Event Map
// ============================================================================

/**
 * Maps every app event name to its payload type.
 * Used by the typed `listen()` wrapper in platform/electron to provide
 * autocomplete on event names and auto-inferred payload types.
 */
export interface AppEventMap {
  // Backend lifecycle
  [BACKEND_PORT_CHANGED]: BackendPortChangedEvent;
  [WORKSPACE_LINK_AVAILABLE]: undefined;

  // Browser
  [BROWSER_NEW_TAB_REQUESTED]: BrowserNewTabRequestedEvent;

  // An agent's tabs in the Browser
  [AGENT_BROWSER_OPEN_TAB]: AgentBrowserOpenTabEvent;
  [AGENT_BROWSER_CLOSE_TAB]: AgentBrowserTabEvent;
  [AGENT_BROWSER_LINK_CLOSED]: AgentBrowserLinkClosedEvent;
  [AGENT_BROWSER_TAB_USED]: AgentBrowserTabUsedEvent;
  [AGENT_BROWSER_POINTER]: AgentBrowserPointerEvent;
  [AGENT_BROWSER_PERSON_IN]: AgentBrowserTabEvent;
}

/** Union of all known app event names */
export type AppEventName = keyof AppEventMap;

/** The platform's verdict on one cloud device verb, verbatim: a failed verb is a result, not an error. */
export interface CloudSimulatorExecResult {
  success: boolean;
  exitCode: number;
  output: string;
  error?: string;
}
