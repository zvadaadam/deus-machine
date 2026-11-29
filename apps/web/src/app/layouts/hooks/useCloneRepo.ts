/**
 * Clone Repository Hook — manages the GitHub clone flow, including background cloning.
 *
 * Extracted from useRepoActions to keep each async flow isolated.
 *
 * Owns:
 * - Clone modal state (show, cloning, error, status, inputs, live git progress)
 * - Background continuation: dismissing the modal while a clone runs hides the dialog
 *   without cancelling Phase 2 (`addRepoOrUseExisting`), so the project is always added
 * - Generation counter for unmount / sequential-clone staleness detection
 * - Multi-phase clone orchestration (git clone → register → Home or background toast)
 */

import { useState, useRef, useCallback, useEffect, useMemo } from "react";
import { toast } from "sonner";
import type { Repository } from "@/features/repository/types";
import { parseGitProgress, type ParsedGitProgress } from "@/features/repository/lib/gitProgress";
import { native } from "@/platform";
import { extractRepoNameFromUrl } from "@/shared/lib/utils";
import { useStream } from "@/shared/hooks/useStream";
import { api } from "@shared/api";
import { getErrorMessage } from "@shared/lib/errors";
import { getRuntimeClient } from "@/platform/ws";

interface UseCloneRepoOptions {
  addRepoOrUseExisting: (path: string) => Promise<Repository>;
  /** The project is registered: where the user goes next. */
  onAdded: (repo: Repository) => void;
}

export function useCloneRepo({ addRepoOrUseExisting, onAdded }: UseCloneRepoOptions) {
  const [cloning, setCloning] = useState(false);
  const [showCloneModal, setShowCloneModal] = useState(false);
  const [cloneError, setCloneError] = useState<string | null>(null);
  const [cloneStatus, setCloneStatus] = useState<string | null>(null);
  const [cloneGithubUrl, setCloneGithubUrl] = useState("");
  const [cloneTargetPath, setCloneTargetPath] = useState("");
  const [cloneRepoName, setCloneRepoName] = useState<string | null>(null);
  const [latestProgressLine, setLatestProgressLine] = useState<string | null>(null);

  // Refs mirrored synchronously so async completions know whether the modal is
  // currently open and whether a clone is already in flight.
  const showCloneModalRef = useRef(showCloneModal);
  const cloningRef = useRef(cloning);

  // Generation counter: prevents unmounted or superseded clone invocations from
  // mutating state. Hiding the modal mid-clone does NOT advance this counter.
  const cloneGenerationRef = useRef(0);
  useEffect(
    () => () => {
      cloneGenerationRef.current++;
    },
    []
  );

  const setShowModal = useCallback((next: boolean) => {
    showCloneModalRef.current = next;
    setShowCloneModal(next);
  }, []);

  // Follow git's own progress lines while the modal is open OR a clone is running
  // in the background, so neither early lines nor background updates are lost.
  useStream(
    api.gitProgress,
    showCloneModal || cloning ? { operation: "clone" } : null,
    ({ line }) => {
      if (line) setLatestProgressLine(line);
    }
  );

  const cloneProgress: ParsedGitProgress = useMemo(
    () =>
      parseGitProgress(latestProgressLine, {
        statusMessage: cloneStatus,
        fallbackPhase: "Connecting",
      }),
    [latestProgressLine, cloneStatus]
  );

  /** Reset all clone state back to a clean idle state. */
  const resetCloneState = useCallback(() => {
    showCloneModalRef.current = false;
    cloningRef.current = false;
    setShowCloneModal(false);
    setCloneError(null);
    setCloneStatus(null);
    setLatestProgressLine(null);
    setCloneGithubUrl("");
    setCloneTargetPath("");
    setCloneRepoName(null);
    setCloning(false);
  }, []);

  /**
   * Clone a GitHub repository with staleness detection and background continuation.
   * Every step is an operation on the host, so it works in both
   * desktop (local backend) and web (relay) modes.
   */
  async function handleCloneRepository(githubUrl: string, targetPath: string) {
    if (cloningRef.current) return;

    const trimmedUrl = githubUrl.trim();
    const trimmedTarget = targetPath.trim();
    setCloneGithubUrl(trimmedUrl);
    setCloneTargetPath(trimmedTarget);

    const repoName = extractRepoNameFromUrl(trimmedUrl);
    if (!repoName) {
      setCloneError("Invalid repository URL");
      return;
    }

    const generation = ++cloneGenerationRef.current;
    const runtime = getRuntimeClient();
    const isStale = () =>
      generation !== cloneGenerationRef.current ||
      runtime.getState() === "disposed" ||
      runtime.getState() === "revoked";

    cloningRef.current = true;
    setCloning(true);
    setCloneError(null);
    setCloneStatus(null);
    setLatestProgressLine(null);
    setCloneRepoName(repoName);

    try {
      let cloneTarget = trimmedTarget;
      if (!cloneTarget) {
        const home = await native.dialog.getHomeDir();
        if (isStale()) return;
        cloneTarget = `${home}/Developer/${repoName}`;
      } else if (!cloneTarget.endsWith(repoName) && !cloneTarget.endsWith(`${repoName}/`)) {
        cloneTarget = `${cloneTarget}/${repoName}`;
      }

      // Ensure WS is connected before starting
      if (!runtime.isConnected()) {
        await runtime.connect();
        if (isStale()) return;
      }

      // Phase 1: Git clone (5min timeout — large repos take a while). Asked of
      // the runtime this flow started on, not whichever is selected by then.
      if (isStale()) return;
      await runtime.call(
        api.gitClone,
        { url: trimmedUrl, targetPath: cloneTarget },
        { timeoutMs: 300_000 }
      );
      if (isStale()) return;

      // Phase 2: Always register the repository, even if the user hid the modal.
      setCloneStatus("Adding repository...");
      const repo = await addRepoOrUseExisting(cloneTarget);
      if (isStale()) return;

      const wasModalOpen = showCloneModalRef.current;
      resetCloneState();

      if (wasModalOpen) {
        onAdded(repo);
        toast.success(`"${repo.name}" cloned`);
      } else {
        toast.success(`"${repo.name}" cloned`, {
          action: {
            label: "Open",
            onClick: () => onAdded(repo),
          },
        });
      }
    } catch (error) {
      if (!isStale()) {
        console.error("Error cloning repository:", error);
        const message = getErrorMessage(error);
        cloningRef.current = false;
        setCloning(false);
        setCloneError(message);
        setCloneStatus(null);
        setLatestProgressLine(null);

        if (!showCloneModalRef.current) {
          toast.error(`Failed to clone "${repoName}"`, {
            description: message,
            action: {
              label: "View",
              onClick: () => setShowModal(true),
            },
          });
        }
      }
    }
  }

  /**
   * Close or hide the clone modal.
   * While cloning, hides the modal so the clone keeps running in the background.
   * When idle, resets inputs and errors cleanly.
   */
  const closeCloneModal = useCallback(() => {
    if (cloningRef.current) {
      setShowModal(false);
      return;
    }
    resetCloneState();
  }, [setShowModal, resetCloneState]);

  /** Dismiss a background clone failure from the sidebar without opening the modal. */
  const dismissCloneError = useCallback(() => {
    if (cloningRef.current) return;
    resetCloneState();
  }, [resetCloneState]);

  const clearCloneError = useCallback(() => {
    setCloneError(null);
  }, []);

  return {
    showCloneModal,
    setShowCloneModal: setShowModal,
    cloning,
    cloneError,
    cloneStatus,
    cloneGithubUrl,
    setCloneGithubUrl,
    cloneTargetPath,
    setCloneTargetPath,
    cloneRepoName,
    cloneProgress,
    closeCloneModal,
    dismissCloneError,
    handleCloneRepository,
    clearCloneError,
  };
}
