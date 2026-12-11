/**
 * Clone Repository Hook — manages the GitHub clone flow.
 *
 * Extracted from useRepoActions to keep each async flow isolated.
 *
 * Flow:
 * 1. User opens CloneRepositoryModal, enters an address, and clicks Clone.
 * 2. Address is validated synchronously via shared `parseCloneAddress`. If invalid,
 *    the error renders inline without closing the modal.
 * 3. Once valid, the modal closes immediately and live progress streams directly
 *    in the sidebar (`SidebarBackgroundClone`).
 * 4. Phase 2 (`addRepoOrUseExisting`) always runs on completion, adding the repo
 *    to the sidebar and showing a toast with an "Open" action.
 * 5. On failure, inputs and error are preserved so clicking the sidebar error row
 *    or toast "Retry" reopens the modal pre-filled.
 */

import { useState, useRef, useCallback, useEffect, useMemo } from "react";
import { toast } from "sonner";
import type { Repository } from "@/features/repository/types";
import { parseGitProgress, type ParsedGitProgress } from "@/features/repository/lib/gitProgress";
import { native } from "@/platform";
import { useStream } from "@/shared/hooks/useStream";
import { api } from "@shared/api";
import { parseCloneAddress, resolveCloneTargetPath } from "@shared/clone-address";
import { getErrorMessage } from "@shared/lib/errors";
import { getRuntimeClient } from "@/platform/ws";

interface UseCloneRepoOptions {
  addRepoOrUseExisting: (path: string) => Promise<Repository>;
  /** The project is registered: where the user goes next when they choose Open. */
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

  const cloningRef = useRef(cloning);
  const cloneRepoNameRef = useRef(cloneRepoName);

  // Generation counter: prevents unmounted or superseded clone invocations from mutating state.
  const cloneGenerationRef = useRef(0);
  useEffect(
    () => () => {
      cloneGenerationRef.current++;
    },
    []
  );

  // Follow git's own progress lines while the modal is open or a clone is running,
  // so early lines are never missed between starting the clone and subscribing.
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
    cloningRef.current = false;
    cloneRepoNameRef.current = null;
    setShowCloneModal(false);
    setCloneError(null);
    setCloneStatus(null);
    setLatestProgressLine(null);
    setCloneGithubUrl("");
    setCloneTargetPath("");
    setCloneRepoName(null);
    setCloning(false);
  }, []);

  /** Open the clone dialog, or inform the user if a clone is already running. */
  const openCloneModal = useCallback(() => {
    if (cloningRef.current) {
      toast.info(`Already cloning "${cloneRepoNameRef.current ?? "repository"}"`);
      return;
    }
    setShowCloneModal(true);
  }, []);

  /**
   * Validate synchronously, close the modal immediately when valid, and run the
   * clone + registration in the sidebar.
   */
  async function handleCloneRepository(githubUrl: string, targetPath: string) {
    if (cloningRef.current) return;

    const trimmedUrl = githubUrl.trim();
    const trimmedTarget = targetPath.trim();
    setCloneGithubUrl(trimmedUrl);
    setCloneTargetPath(trimmedTarget);

    const parsed = parseCloneAddress(trimmedUrl);
    if (!parsed.ok) {
      setCloneError(parsed.reason);
      return;
    }

    const repoName = parsed.address.name;
    const generation = ++cloneGenerationRef.current;
    const runtime = getRuntimeClient();
    const isStale = () =>
      generation !== cloneGenerationRef.current ||
      runtime.getState() === "disposed" ||
      runtime.getState() === "revoked";

    cloningRef.current = true;
    cloneRepoNameRef.current = repoName;
    setShowCloneModal(false);
    setCloning(true);
    setCloneError(null);
    setCloneStatus(null);
    setLatestProgressLine(null);
    setCloneRepoName(repoName);

    try {
      let baseDir = trimmedTarget;
      if (!baseDir) {
        const home = await native.dialog.getHomeDir();
        if (isStale()) return;
        baseDir = `${home}/Developer`;
      }
      const cloneTarget = resolveCloneTargetPath(baseDir, repoName);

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

      // Phase 2: Register repository so it immediately appears in the sidebar.
      setCloneStatus("Adding repository...");
      const repo = await addRepoOrUseExisting(cloneTarget);
      if (isStale()) return;

      resetCloneState();
      toast.success(`"${repo.name}" cloned`, {
        action: {
          label: "Open",
          onClick: () => onAdded(repo),
        },
      });
    } catch (error) {
      if (!isStale()) {
        console.error("Error cloning repository:", error);
        const message = getErrorMessage(error);
        cloningRef.current = false;
        setCloning(false);
        setCloneError(message);
        setCloneStatus(null);
        setLatestProgressLine(null);

        toast.error(`Failed to clone "${repoName}"`, {
          description: message,
          action: {
            label: "Retry",
            onClick: () => setShowCloneModal(true),
          },
        });
      }
    }
  }

  /** Close the idle clone modal and clear its inputs and errors. */
  const closeCloneModal = useCallback(() => {
    if (cloningRef.current) {
      setShowCloneModal(false);
      return;
    }
    resetCloneState();
  }, [resetCloneState]);

  /** Dismiss a clone failure from the sidebar without reopening the modal. */
  const dismissCloneError = useCallback(() => {
    if (cloningRef.current) return;
    resetCloneState();
  }, [resetCloneState]);

  const clearCloneError = useCallback(() => {
    setCloneError(null);
  }, []);

  return {
    showCloneModal,
    openCloneModal,
    cloning,
    cloneError,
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
