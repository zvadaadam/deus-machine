import { useState, useEffect } from "react";
import { capabilities } from "@/platform/capabilities";

/**
 * Tracks Electron window fullscreen state and toggles a `.fullscreen` class on
 * `<html>`, mirroring the existing `.electron` class pattern from main.tsx.
 *
 * macOS hides traffic lights in fullscreen, so CSS uses
 * `.electron:not(.fullscreen)` to conditionally apply titlebar clearance padding.
 *
 * Uses the preload bridge's `onFullscreenChange` listener (main process sends
 * events on enter-full-screen / leave-full-screen).
 */
export function useIsFullscreen(): boolean {
  const [isFullscreen, setIsFullscreen] = useState(false);

  useEffect(() => {
    if (!capabilities.nativeWindowChrome) return;
    let active = true;

    void window
      .electronAPI!.isFullscreen()
      .then((fs) => {
        if (!active) return;
        setIsFullscreen(fs);
        document.documentElement.classList.toggle("fullscreen", fs);
      })
      .catch(() => {
        // API not available
      });

    // Listen for fullscreen changes from the main process
    const unlisten = window.electronAPI!.onFullscreenChange(({ isFullscreen: fs }) => {
      setIsFullscreen(fs);
      document.documentElement.classList.toggle("fullscreen", fs);
    });

    return () => {
      active = false;
      unlisten();
      document.documentElement.classList.remove("fullscreen");
    };
  }, []);

  return isFullscreen;
}
