import { useState, useEffect, createElement } from "react";
import { AlertCircle, FolderOpen, Loader2, Check } from "lucide-react";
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
import { api } from "@shared/api";
import { useStream } from "@/shared/hooks/useStream";
import { native, capabilities } from "@/platform";
import { useIsMobile } from "@/shared/hooks/use-mobile";
import { cn } from "@/shared/lib/utils";
import { GitHubIcon } from "@/shared/components/icons/GitHubIcon";
import { useGhStatus } from "@/features/workspace/api";
import { PROJECT_TEMPLATES, type ProjectTemplate } from "../lib/templates";
import { GitProgressCard } from "./GitProgressCard";

export interface StartNewProjectTemplate {
  type: "empty" | "github";
  url?: string;
}

interface StartNewProjectModalProps {
  show: boolean;
  creating: boolean;
  error: string | null;
  statusMessage?: string | null;
  onClose: () => void;
  onCreateProject: (
    projectName: string,
    targetPath: string,
    template?: StartNewProjectTemplate
  ) => void;
  onClearError: () => void;
}

export function StartNewProjectModal({
  show,
  creating,
  error,
  statusMessage,
  onClose,
  onCreateProject,
  onClearError,
}: StartNewProjectModalProps) {
  const isMobile = useIsMobile();
  const [projectName, setProjectName] = useState("");
  const [basePath, setBasePath] = useState("");
  const [defaultBasePath, setDefaultBasePath] = useState("");
  const [selectedTemplate, setSelectedTemplate] = useState<ProjectTemplate>(PROJECT_TEMPLATES[0]);
  const [latestLine, setLatestLine] = useState<string | null>(null);
  const githubUsername = useGhStatus().data?.login ?? null;

  // Resolve default destination path on mount
  useEffect(() => {
    if (!show) return;
    (async () => {
      const home = await native.dialog.getHomeDir();
      // getHomeDir returns "~" in web mode (no IPC) — don't use tilde as a path
      if (home && home !== "~") {
        setDefaultBasePath(isMobile ? `${home}/.deus/repos` : `${home}/Developer`);
      }
      if (isMobile) setBasePath("");
    })();
  }, [show, isMobile]);

  // Git's own progress lines. Followed while the dialog is open, so the
  // first lines are not lost to a subscription made after the work began.
  useStream(api.gitProgress, show ? { operation: "init" } : null, ({ line }) => {
    if (line) setLatestLine(line);
  });

  const effectiveBasePath = isMobile ? defaultBasePath : basePath.trim() || defaultBasePath;
  const fullPath = projectName.trim() ? `${effectiveBasePath}/${projectName.trim()}` : "";

  function handleCreate() {
    if (!projectName.trim()) return;
    onClearError();
    setLatestLine(null);
    const template: StartNewProjectTemplate | undefined =
      selectedTemplate.type === "empty"
        ? undefined
        : { type: selectedTemplate.type, url: selectedTemplate.url };
    onCreateProject(projectName.trim(), fullPath, template);
  }

  const handleNameChange = (value: string) => {
    // Allow alphanumeric, dashes, underscores, dots — strip other chars
    const sanitized = value.replace(/[^a-zA-Z0-9._-]/g, "");
    setProjectName(sanitized);
    if (error) onClearError();
  };

  const handleClose = () => {
    setProjectName("");
    setBasePath("");
    setSelectedTemplate(PROJECT_TEMPLATES[0]);
    setLatestLine(null);
    onClose();
  };

  const handleBrowse = async () => {
    try {
      const selected = await native.dialog.pickFolder();
      if (typeof selected === "string") {
        setBasePath(selected);
      }
    } catch (err) {
      console.error("Error opening folder picker:", err);
    }
  };

  return (
    <Dialog open={show} onOpenChange={(open) => !open && handleClose()}>
      <DialogContent className="sm:max-w-[440px]">
        <DialogHeader>
          <DialogTitle>Start New Project</DialogTitle>
          <DialogDescription className="text-text-muted text-xs">
            Create a new project from scratch.
          </DialogDescription>
        </DialogHeader>

        <div className="grid min-w-0 gap-4">
          {/* Project name */}
          <div className="grid min-w-0 gap-2">
            <Label htmlFor="project-name">Project name</Label>
            <Input
              id="project-name"
              placeholder="my-project"
              value={projectName}
              onChange={(e) => handleNameChange(e.target.value)}
              disabled={creating}
              autoFocus
              onKeyDown={(e) => {
                if (e.key === "Enter" && projectName.trim() && !creating) {
                  handleCreate();
                }
              }}
            />
            {githubUsername && (
              <div className="text-text-muted flex min-w-0 items-center gap-1.5 text-xs">
                <GitHubIcon className="text-text-disabled h-3.5 w-3.5 shrink-0" />
                <span className="min-w-0 truncate">
                  <span className="text-text-secondary font-medium">{githubUsername}</span>
                  <span className="text-text-disabled"> / </span>
                  {projectName.trim() ? (
                    <span className="text-text-secondary font-medium">{projectName.trim()}</span>
                  ) : (
                    <span className="text-text-disabled">project-name</span>
                  )}
                </span>
              </div>
            )}
          </div>

          {/* Location picker — hidden on mobile */}
          {!isMobile && (
            <div className="grid min-w-0 gap-2">
              <Label htmlFor="base-path">Location</Label>
              <div className="flex min-w-0 gap-2">
                <Input
                  id="base-path"
                  placeholder={defaultBasePath || "~/Developer"}
                  value={basePath}
                  onChange={(e) => setBasePath(e.target.value)}
                  disabled={creating}
                  className="min-w-0 flex-1"
                />
                {capabilities.nativeFolderPicker && (
                  <Button
                    type="button"
                    variant="outline"
                    size="icon"
                    onClick={handleBrowse}
                    disabled={creating}
                    title="Browse"
                  >
                    <FolderOpen className="h-4 w-4" />
                  </Button>
                )}
              </div>
            </div>
          )}

          {/* Template selector */}
          {PROJECT_TEMPLATES.length > 1 && (
            <div className="grid min-w-0 gap-2">
              <Label>Template</Label>
              <div className="grid min-w-0 gap-1.5">
                {PROJECT_TEMPLATES.map((tpl) => {
                  const isSelected = tpl.id === selectedTemplate.id;
                  return (
                    <button
                      key={tpl.id}
                      type="button"
                      onClick={() => setSelectedTemplate(tpl)}
                      disabled={creating}
                      className={cn(
                        "control-interaction flex min-w-0 items-center gap-3 rounded-lg border px-3 py-2.5 text-left",
                        isSelected
                          ? "border-primary/40 bg-primary/5"
                          : "border-border-subtle hover:bg-bg-raised/40"
                      )}
                    >
                      <div className="bg-bg-muted flex h-7 w-7 shrink-0 items-center justify-center rounded-md">
                        {createElement(tpl.icon, {
                          className: cn(
                            "h-3.5 w-3.5",
                            isSelected ? "text-primary" : "text-text-tertiary"
                          ),
                        })}
                      </div>
                      <div className="min-w-0 flex-1">
                        <p className="text-text-primary truncate text-sm font-medium">{tpl.name}</p>
                        <p className="text-text-muted truncate text-xs">{tpl.description}</p>
                      </div>
                      {isSelected && <Check className="text-primary h-4 w-4 shrink-0" />}
                    </button>
                  );
                })}
              </div>
            </div>
          )}
        </div>

        {creating && (
          <GitProgressCard
            line={latestLine}
            statusMessage={statusMessage}
            fallbackPhase="Initializing"
          />
        )}

        {error && !creating && (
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
          <Button variant="outline" onClick={handleClose}>
            Cancel
          </Button>
          <Button onClick={handleCreate} disabled={creating || !fullPath}>
            {creating ? (
              <>
                <Loader2 className="h-4 w-4 animate-spin" />
                Creating...
              </>
            ) : (
              "Create Project"
            )}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
