/**
 * Where a workspace's things are, as two rules every surface asks instead of
 * deciding for itself.
 *
 * 1. `localFolder`: the workspace's folder on the computer whose backend this
 *    window talks to, or null (a cloud workspace, or one with no checkout yet).
 *    Whatever needs a local folder (an editor, Finder, this computer's agent
 *    configuration) offers nothing when it is null; what opens it here (an
 *    editor, Finder) also needs the desktop app (`openableFolder`).
 * 2. `openAddress` / `openFile` decide where chat links, files and addresses
 *    from New Tab open. A cloud workspace's internet addresses open in the
 *    person's browser, its localhost addresses and files on the cloud computer.
 */
import { match } from "ts-pattern";
import type { Workspace } from "@shared/types/workspace";
import { capabilities } from "@/platform/capabilities";
import { resolveCloudPreviewUrl } from "@/features/browser/lib/cloudPreview";
import { hasCheckout } from "./startState";

export function localFolder(
  workspace: Pick<Workspace, "kind" | "workspace_path" | "current_session_id">
): string | null {
  if (workspace.kind === "cloud" || !hasCheckout(workspace)) return null;
  return workspace.workspace_path || null;
}

/**
 * Rule 1 for what opens a folder or file on this computer (an editor, Finder,
 * the default app): the folder, when this client can open things there (the
 * desktop app). The one check the header's Open, ⌘O, the palette and the
 * chat's Open and Reveal share.
 */
export function openableFolder(
  workspace: Pick<Workspace, "kind" | "workspace_path" | "current_session_id">,
  opensLocally: boolean = capabilities.openInExternalApp
): string | null {
  return opensLocally ? localFolder(workspace) : null;
}

/**
 * Which agent configuration applies to a workspace's agent: on this computer,
 * this computer's own (`~/.claude`) and its folder's (none before it has a
 * checkout); in the cloud, none from this computer: the agent does not run here.
 */
export type AgentConfigReach = { where: "local"; folder: string | null } | { where: "cloud" };

export function agentConfigOf(
  workspace: Pick<Workspace, "kind" | "workspace_path" | "current_session_id">
): AgentConfigReach {
  if (workspace.kind === "cloud") return { where: "cloud" };
  return { where: "local", folder: localFolder(workspace) };
}

/** What rule 2 reads of where the chat is. */
export interface ChatPlace {
  cloud: boolean;
  /** Rule 1's answer for the chat's workspace. */
  folder: string | null;
  /** This surface can show a dedicated File tab. */
  fileTab?: boolean;
  /** Cloud only: the computer's preview address (`{{port}}` placeholder), when it reported
   *  one; null when it reported none, undefined when this window has not heard it. */
  previewTemplate?: string | null;
  /** Cloud only: this window shows the cloud preview (the Browser tab). */
  previewTab?: boolean;
  /** Local only: this client has a Browser tab (`tabsFor`: the desktop app with
   *  its setting on). False opens addresses in the person's browser. */
  browserTab?: boolean;
  /** Local only: this client previews the computer's localhost ports through a remote tunnel
   *  (relayed web or mobile browser without Electron's nativeBrowser). */
  remoteLocalPreview?: boolean;
  /** Local only: this window can show the remote local preview in an in-app tab
   *  (desktop Browser tab or mobile Preview tab). */
  localPreviewTab?: boolean;
}

export type ChatOpening =
  /** This computer's Browser tab. */
  | { to: "browser-tab"; url: string }
  /** Remote local preview (the Browser/Preview tab of a relayed local workspace), at this port
   *  with the address's path, query and fragment (`rest`). */
  | { to: "local-preview"; port: number; rest: string }
  /** Open a relayed local workspace's localhost address in a new browser tab after opening its tunnel. */
  | { to: "local-preview-external"; port: number; rest: string }
  /** The cloud preview (the Browser tab of a cloud workspace), at this port, with the
   *  address's path, query and fragment (`rest`): never a host, which is the computer's. */
  | { to: "cloud-preview"; port: number; rest: string }
  /** The person's own browser. */
  | { to: "external"; url: string }
  /** This computer's file, previewed in the Browser tab (`/workspaces/:id/file-preview`). */
  | { to: "file-preview"; path: string }
  /** A surface without a File tab shows the working file full-screen. */
  | { to: "file-viewer"; path: string }
  /** The Files (or Changes) tab of the workspace. */
  | { to: "files"; path: string; target: "files" | "changes" }
  | { to: "default-app"; path: string }
  | { to: "finder"; path: string }
  /** It cannot open from here: say so. */
  | { to: "say"; message: string }
  /** Nothing to offer: the action is not shown. */
  | { to: "none" };

export const CLOUD_LOCALHOST = "That address is on the cloud computer";
export const CLOUD_FILE_UNSHOWN = "This file is on the cloud computer and can't be shown here";

const LOOPBACK = new Set(["localhost", "127.0.0.1", "0.0.0.0", "::1", "[::1]"]);

/** The port and path of an address on localhost, or null for an address on the internet. */
function onLocalhost(url: string): { port: number; rest: string } | null {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  if (!LOOPBACK.has(parsed.hostname.toLowerCase())) return null;
  const port = Number(parsed.port || (parsed.protocol === "https:" ? 443 : 80));
  return { port, rest: `${parsed.pathname}${parsed.search}${parsed.hash}` };
}

/**
 * An external click on a cloud computer's or relayed Mac's localhost needs its preview address.
 */
export function needsPreviewAddress(
  url: string,
  place: Pick<ChatPlace, "cloud" | "remoteLocalPreview">
): boolean {
  return (place.cloud || place.remoteLocalPreview === true) && onLocalhost(url) !== null;
}

/**
 * An HTTP(S) address from chat or New Tab. `external` opens the person's browser.
 */
export function openAddress(url: string, place: ChatPlace, external = false): ChatOpening {
  if (!place.cloud) {
    if (place.remoteLocalPreview) {
      const local = onLocalhost(url);
      if (!local) return { to: "external", url };
      return external || place.localPreviewTab === false
        ? { to: "local-preview-external", ...local }
        : { to: "local-preview", ...local };
    }
    // The Browser tab only where this client has one; elsewhere the person's browser.
    return external || place.browserTab === false
      ? { to: "external", url }
      : { to: "browser-tab", url };
  }
  const local = onLocalhost(url);
  if (!local) return { to: "external", url };
  if (!external && !place.previewTab) return { to: "say", message: CLOUD_LOCALHOST };
  if (place.previewTemplate === undefined) {
    if (!external) return { to: "cloud-preview", ...local };
    return {
      to: "say",
      message: "The cloud preview address isn't known yet. Try again in a moment.",
    };
  }
  const preview = resolveCloudPreviewUrl(place.previewTemplate, local.port, local.rest);
  if (!preview) return { to: "say", message: CLOUD_LOCALHOST };
  return external ? { to: "external", url: preview } : { to: "cloud-preview", ...local };
}

export type FileHow = "preview" | "files" | "changes" | "default-app" | "finder";

const SHOWN_AS_TEXT = /\.(?:html?|md|mdx|csv|tsv)$/iu;

/** A workspace file from the chat, by what the click asks for. */
export function openFile(path: string, place: ChatPlace, how: FileHow): ChatOpening {
  const opening = match(how)
    .with("files", "changes", (target) => ({ to: "files" as const, path, target }))
    .with("preview", () =>
      !place.cloud
        ? { to: "file-preview" as const, path }
        : // The cloud computer's files open in the Files tab, which shows text.
          SHOWN_AS_TEXT.test(path)
          ? { to: "files" as const, path, target: "files" as const }
          : { to: "say" as const, message: CLOUD_FILE_UNSHOWN }
    )
    .with("default-app", () =>
      place.folder ? { to: "default-app" as const, path } : { to: "none" as const }
    )
    .with("finder", () =>
      place.folder ? { to: "finder" as const, path } : { to: "none" as const }
    )
    .exhaustive();
  return opening.to === "files" && opening.target === "files" && place.fileTab === false
    ? { to: "file-viewer", path }
    : opening;
}
