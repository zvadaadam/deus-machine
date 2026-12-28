/** Browser: local dev servers found on this computer, a cloud workspace's preview address, browser sign-in import, and local previews. */

import { z } from "zod";
import type { BrowserId, BrowserProfile, ImportCookie } from "../types/browser-import";
import type { LocalServersSnapshot } from "../types/local-server";
import { live, out, read, write } from "./op";
import { stream } from "./stream";
import type { CloudPreviewEvent } from "../events";

/** The dev servers answering on this computer's common ports, for the Browser tab's empty state. */
export const localServers = live({ name: "localServers", output: out<LocalServersSnapshot>() });

/**
 * The address template of a cloud workspace's sandbox (`https://{{port}}-<sandbox>.e2b.app`).
 * `null` when the platform reports no sandbox; `undefined` when the backend has
 * not been told yet, in which case the template follows as a `cloudPreviewChanges` event.
 */
export const cloudPreview = read({
  name: "cloudPreview",
  input: z.object({ workspaceId: z.string().min(1) }),
  output: out<string | null | undefined>(),
});

/** A cloud workspace's preview address changed (it changes each time its sandbox is rebuilt). */
export const cloudPreviewChanges = stream({
  name: "cloudPreviewChanges",
  scope: z.object({ workspaceId: z.string() }),
  event: out<CloudPreviewEvent>(),
});

/** The Chromium browser profiles on this computer whose sign-ins the Browser tab can import. */
export const browserProfiles = read({ name: "browserProfiles", output: out<BrowserProfile[]>() });

/**
 * One profile's cookies, decrypted, for the desktop to put into the Browser tab.
 * The first read per browser waits on the macOS Keychain prompt. This computer's window only.
 */
export const browserCookies = read({
  name: "browserCookies",
  input: z.object({
    browserId: z.enum(["chrome", "brave", "edge", "arc"] as const satisfies readonly BrowserId[]),
    profileDir: z.string().min(1),
  }),
  output: out<ImportCookie[]>(),
});

/** Open or reuse a remote HTTPS preview tunnel for a localhost port on this computer. */
export const openLocalPreview = write({
  name: "openLocalPreview",
  input: z.object({
    port: z.number().int().min(1).max(65535),
    rotate: z.boolean().optional(),
  }),
  output: out<{ port: number; url: string }>(),
});

/** Close a remote localhost preview grant and terminate its live HTTP/WS streams. */
export const closeLocalPreview = write({
  name: "closeLocalPreview",
  input: z.object({ port: z.number().int().min(1).max(65535) }),
  output: out<{ closed: boolean }>(),
});

/** Active remote localhost preview grants currently served by this computer. */
export const localPreviews = live({
  name: "localPreviews",
  output: out<Array<{ port: number; url: string }>>(),
});
