import { useState, useEffect, useCallback } from "react";
import { AlertCircle, Folder, FolderOpen, Loader2 } from "lucide-react";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogFooter,
  DialogDescription,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Button } from "@/components/ui/button";
import { native, capabilities } from "@/platform";
import { useIsMobile } from "@/shared/hooks/use-mobile";
import { extractRepoNameFromUrl } from "@/shared/lib/utils";
import type { ParsedGitProgress } from "../lib/gitProgress";
import { GitProgressCard } from "./GitProgressCard";

interface CloneRepositoryModalProps {
  show: boolean;
  cloning: boolean;
  error: string | null;
  githubUrl: string;
  targetPath: string;
  progress: ParsedGitProgress;
  onGithubUrlChange: (url: string) => void;
  onTargetPathChange: (path: string) => void;
  onClose: () => void;
  onClone: (githubUrl: string, targetPath: string) => void;
  onClearError: () => void;
}

export function CloneRepositoryModal({
  show,
  cloning,
  error,
  githubUrl,
  targetPath,
  progress,
  onGithubUrlChange,
  onTargetPathChange,
  onClose,
  onClone,
  onClearError,
}: CloneRepositoryModalProps) {
  const isMobile = useIsMobile();
  const [defaultPath, setDefaultPath] = useState("");

  // Resolve default destination path on open.
  useEffect(() => {
    if (!show) return;
    (async () => {
      try {
        const home = await native.dialog.getHomeDir();
        setDefaultPath(isMobile ? `${home}/.deus/repos` : `${home}/Developer`);
      } catch {
        setDefaultPath(isMobile ? "~/.deus/repos" : "~/Developer");
      }
      if (isMobile && !cloning) onTargetPathChange("");
    })();
  }, [show, isMobile, cloning, onTargetPathChange]);

  const repoName = extractRepoNameFromUrl(githubUrl);
  const normalizedBaseDir = (targetPath.trim() || defaultPath || "~/Developer").replace(/\/+$/, "");
  const resolvedDestination = repoName
    ? normalizedBaseDir === repoName || normalizedBaseDir.endsWith(`/${repoName}`)
      ? normalizedBaseDir
      : `${normalizedBaseDir}/${repoName}`
    : null;
  const resolvedLastSlash = resolvedDestination ? resolvedDestination.lastIndexOf("/") : -1;
  const resolvedParentPrefix =
    resolvedDestination && resolvedLastSlash >= 0
      ? resolvedDestination.slice(0, resolvedLastSlash + 1)
      : "";
  const resolvedFolderName =
    resolvedDestination && resolvedLastSlash >= 0
      ? resolvedDestination.slice(resolvedLastSlash + 1)
      : (resolvedDestination ?? "");

  const handleClone = useCallback(() => {
    if (!githubUrl.trim() || cloning) return;
    onClearError();
    const effectivePath = isMobile ? defaultPath : targetPath.trim();
    onClone(githubUrl.trim(), effectivePath);
  }, [githubUrl, cloning, isMobile, defaultPath, targetPath, onClearError, onClone]);

  const handleUrlChange = (value: string) => {
    onGithubUrlChange(value);
    if (error) onClearError();
  };

  const handleBrowse = async () => {
    try {
      const selected = await native.dialog.pickFolder();
      if (typeof selected === "string") {
        onTargetPathChange(selected);
      }
    } catch (err) {
      console.error("Error opening folder picker:", err);
    }
  };

  return (
    <Dialog open={show} onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="gap-4 sm:max-w-[440px]">
        <DialogHeader>
          <DialogTitle>Clone repository</DialogTitle>
          <DialogDescription className="text-text-muted text-xs">
            Clone a Git repository into a local folder.
          </DialogDescription>
        </DialogHeader>

        <div className="grid min-w-0 gap-4">
          <div className="grid min-w-0 gap-2">
            <Label htmlFor="github-url">Repository URL</Label>
            <Input
              id="github-url"
              placeholder="owner/repo or https://github.com/owner/repo"
              value={githubUrl}
              onChange={(e) => handleUrlChange(e.target.value)}
              disabled={cloning}
              autoFocus
              onKeyDown={(e) => {
                if (e.key === "Enter" && githubUrl.trim() && !cloning) {
                  handleClone();
                }
              }}
            />
          </div>

          {/* Destination picker -- hidden on mobile */}
          {!isMobile && (
            <div className="grid min-w-0 gap-2">
              <Label htmlFor="target-path">Destination</Label>
              <div className="flex min-w-0 gap-2">
                <Input
                  id="target-path"
                  placeholder={defaultPath || "~/Developer"}
                  value={targetPath}
                  onChange={(e) => onTargetPathChange(e.target.value)}
                  disabled={cloning}
                  className="min-w-0 flex-1"
                />
                {capabilities.nativeFolderPicker && (
                  <Button
                    type="button"
                    variant="outline"
                    size="icon"
                    onClick={handleBrowse}
                    disabled={cloning}
                    title="Browse"
                  >
                    <FolderOpen className="h-4 w-4" />
                  </Button>
                )}
              </div>
              <div className="text-text-muted flex min-w-0 items-center gap-1.5 text-xs">
                <Folder className="text-text-disabled size-3.5 shrink-0" />
                <span
                  data-slot="clone-destination-preview"
                  className="min-w-0 truncate font-mono text-[11px]"
                  title={resolvedDestination ?? `${normalizedBaseDir}/<repo>`}
                >
                  {resolvedDestination ? (
                    <>
                      <span>{resolvedParentPrefix}</span>
                      <span className="text-text-secondary font-medium">{resolvedFolderName}</span>
                    </>
                  ) : (
                    <>
                      <span>{normalizedBaseDir}/</span>
                      <span className="text-text-disabled">repo</span>
                    </>
                  )}
                </span>
              </div>
            </div>
          )}
        </div>

        {cloning && <GitProgressCard progress={progress} />}

        {error && !cloning && (
          <div
            role="alert"
            className="border-destructive/20 bg-destructive/10 flex min-w-0 items-start gap-2.5 rounded-xl border px-3.5 py-2.5"
          >
            <AlertCircle className="text-destructive mt-0.5 size-3.5 shrink-0" />
            <p className="text-destructive min-w-0 flex-1 text-xs leading-relaxed [overflow-wrap:anywhere] break-words">
              {error}
            </p>
          </div>
        )}

        <DialogFooter className="pt-1">
          <Button variant="outline" onClick={onClose}>
            {cloning ? "Run in background" : "Cancel"}
          </Button>
          <Button onClick={handleClone} disabled={cloning || !githubUrl.trim()}>
            {cloning ? (
              <>
                <Loader2 className="h-4 w-4 animate-spin" />
                Cloning...
              </>
            ) : (
              "Clone"
            )}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
