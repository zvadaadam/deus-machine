// platform/native/artifacts.ts
// Capability-gated Electron IPC wrapper for process-isolated `deus-artifact://`
// rendering and native region screenshot capture (for visual annotations).
// On Hosted Web / Mobile, all calls cleanly return null / no-op so components
// fall back to double-sandboxed srcDoc and HTML/SVG canvas capture without any
// `isElectronEnv` checks.

import { invoke } from "../electron/invoke";

export interface CapturedRegion {
  dataUrl: string;
  width: number;
  height: number;
}

function hasElectronInvoke(): boolean {
  return typeof window !== "undefined" && typeof window.electronAPI?.invoke === "function";
}

export async function setPage(
  pageId: string,
  version: number | string,
  html: string
): Promise<string | null> {
  if (!hasElectronInvoke()) return null;
  try {
    const result = await invoke<{ url?: string }>("artifact_set_page", { pageId, version, html });
    return typeof result?.url === "string" ? result.url : null;
  } catch (error) {
    console.warn(
      "[artifacts] artifact_set_page IPC failed; falling back to sandboxed srcDoc",
      error
    );
    return null;
  }
}

export async function releasePage(pageId: string, version: number | string): Promise<void> {
  if (!hasElectronInvoke()) return;
  try {
    await invoke("artifact_release_page", { pageId, version });
  } catch (error) {
    console.warn("[artifacts] artifact_release_page IPC failed", error);
  }
}

export async function captureRegion(rect: {
  x: number;
  y: number;
  width: number;
  height: number;
}): Promise<CapturedRegion | null> {
  if (!hasElectronInvoke()) return null;
  try {
    const result = await invoke<CapturedRegion>("artifact_capture_region", rect);
    return result && typeof result.dataUrl === "string" ? result : null;
  } catch (error) {
    console.warn("[artifacts] artifact_capture_region IPC failed", error);
    return null;
  }
}
