/**
 * ChangesDiffViewer — Scrollable container for all changed files' diffs.
 *
 * Files start collapsed by default for a clean scannable overview.
 * Reads expanded file state directly from `workspaceLayoutStore` via
 * `useExpandedDiffFiles`, preserving open diffs across tab switches.
 */

import { forwardRef, useImperativeHandle, useRef, useCallback, useState, useEffect } from "react";
import { cn } from "@/shared/lib/utils";
import { useExpandedDiffFiles } from "../hooks/useWorkspaceLayout";
import { workspaceLayoutActions } from "../store";
import { ChangesDiffSection } from "./ChangesDiffSection";
import type { FileChange } from "@/shared/types";

export interface ChangesDiffViewerRef {
  scrollToFile: (path: string) => void;
}

interface ChangesDiffViewerProps {
  workspaceId: string;
  fileChanges: FileChange[];
  /** Additional class names for the root container */
  className?: string;
}

export const ChangesDiffViewer = forwardRef<ChangesDiffViewerRef, ChangesDiffViewerProps>(
  function ChangesDiffViewer({ workspaceId, fileChanges, className }, ref) {
    const { expandedFiles, toggleFile, expandFile } = useExpandedDiffFiles(workspaceId);
    const sectionRefsMap = useRef(new Map<string, HTMLDivElement>());
    const scrollContainerRef = useRef<HTMLDivElement | null>(null);
    const [scrollRoot, setScrollRoot] = useState<HTMLDivElement | null>(null);
    const [activeFile, setActiveFile] = useState<string | null>(null);

    const setScrollContainer = useCallback((el: HTMLDivElement | null) => {
      scrollContainerRef.current = el;
      setScrollRoot(el);
    }, []);

    // Ref-based stable wrappers for values read inside scroll handlers
    const workspaceIdRef = useRef(workspaceId);
    const fileChangesRef = useRef(fileChanges);
    const expandedFilesRef = useRef(expandedFiles);

    useEffect(() => {
      workspaceIdRef.current = workspaceId;
      fileChangesRef.current = fileChanges;
      expandedFilesRef.current = expandedFiles;
    });

    // Clear ref maps on unmount to prevent stale entries
    useEffect(() => {
      const refs = sectionRefsMap.current;
      return () => {
        refs.clear();
      };
    }, []);

    // Resolve a file path to its DOM element — ref map first, DOM query fallback.
    const resolveSection = useCallback((path: string): HTMLElement | null => {
      const el = sectionRefsMap.current.get(path);
      if (el) return el;
      return (
        scrollContainerRef.current?.querySelector(`[data-diff-path="${CSS.escape(path)}"]`) ?? null
      );
    }, []);

    // Scroll-spy: find topmost visible section and sync to store.
    const activeFileRef = useRef<{ workspaceId: string; path: string | null }>({
      workspaceId,
      path: null,
    });

    const setActiveFilePath = useCallback((path: string | null) => {
      const currentWorkspaceId = workspaceIdRef.current;
      const prev = activeFileRef.current;
      if (prev.workspaceId === currentWorkspaceId && prev.path === path) return;
      activeFileRef.current = { workspaceId: currentWorkspaceId, path };
      setActiveFile(path);
      workspaceLayoutActions.setSelectedFilePath(currentWorkspaceId, path);
    }, []);

    const handleToggleFile = useCallback(
      (filePath: string) => {
        setActiveFilePath(filePath);
        toggleFile(filePath);
      },
      [setActiveFilePath, toggleFile]
    );

    useEffect(() => {
      const container = scrollContainerRef.current;
      if (!container) return;

      let rafId = 0;

      const updateActiveFile = () => {
        rafId = 0;
        const changes = fileChangesRef.current;
        if (changes.length === 0) return;

        // When scrolled to the very top with no files expanded, avoid spuriously
        // marking an arbitrary mid-viewport collapsed row as active.
        const expanded = expandedFilesRef.current;
        if (container.scrollTop <= 4 && expanded.size === 0) {
          return;
        }

        const containerRect = container.getBoundingClientRect();
        const threshold =
          expanded.size > 0
            ? containerRect.top + containerRect.height * 0.33
            : containerRect.top + 48;

        let best: string | null = null;

        for (const { file: path } of changes) {
          const el = sectionRefsMap.current.get(path);
          if (!el) continue;

          const rect = el.getBoundingClientRect();
          if (rect.bottom > containerRect.top && rect.top <= threshold) {
            best = path;
          }
        }

        if (best === null) {
          for (let i = changes.length - 1; i >= 0; i--) {
            const path = changes[i].file;
            const el = sectionRefsMap.current.get(path);
            if (!el) continue;
            const rect = el.getBoundingClientRect();
            if (rect.top < containerRect.bottom && rect.bottom > containerRect.top) {
              best = path;
              break;
            }
          }
        }

        setActiveFilePath(best);
      };

      const onScroll = () => {
        if (rafId === 0) {
          rafId = requestAnimationFrame(updateActiveFile);
        }
      };

      container.addEventListener("scroll", onScroll, { passive: true });

      return () => {
        container.removeEventListener("scroll", onScroll);
        if (rafId !== 0) cancelAnimationFrame(rafId);
      };
    }, [setActiveFilePath]);

    // Expose scrollToFile to parent — expands the target file if collapsed and
    // smoothly scrolls it into view.
    useImperativeHandle(
      ref,
      () => ({
        scrollToFile(path: string) {
          expandFile(path);
          setActiveFilePath(path);
          requestAnimationFrame(() => {
            const el = resolveSection(path);
            if (el) {
              el.scrollIntoView({ behavior: "smooth", block: "start" });
            }
          });
        },
      }),
      [expandFile, resolveSection, setActiveFilePath]
    );

    const sectionRefCallback = useCallback((filePath: string, el: HTMLDivElement | null) => {
      if (el) {
        sectionRefsMap.current.set(filePath, el);
      } else {
        sectionRefsMap.current.delete(filePath);
      }
    }, []);

    return (
      <div className={cn("flex h-full flex-col overflow-hidden", className)}>
        <div ref={setScrollContainer} className="flex-1 overflow-y-auto pb-4">
          <div className="flex flex-col gap-px px-1.5 py-1.5">
            {fileChanges.map((change) => (
              <ChangesDiffSection
                key={change.file}
                workspaceId={workspaceId}
                fileChange={change}
                collapsed={!expandedFiles.has(change.file)}
                isActive={activeFile === change.file}
                scrollRoot={scrollRoot}
                onToggle={handleToggleFile}
                sectionRef={sectionRefCallback}
              />
            ))}
          </div>
        </div>
      </div>
    );
  }
);
