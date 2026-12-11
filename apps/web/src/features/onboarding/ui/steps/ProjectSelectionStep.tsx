import { useCallback, useMemo, useState } from "react";
import { toast } from "sonner";
import { AlertCircle, FolderOpen, GitBranch, Loader2 } from "lucide-react";
import { api } from "@shared/api";
import { parseCloneAddress } from "@shared/clone-address";
import { getErrorMessage } from "@shared/lib/errors";
import { useAddRepo } from "@/features/repository/api";
import { native } from "@/platform";
import { capabilities } from "@/platform/capabilities";
import { getRuntimeClient } from "@/platform/ws";
import { uiActions } from "@/shared/stores/uiStore";
import { useRecentProjects } from "../../api";
import { classifyCloneConflict } from "../../lib/deus-import";
import { OnboardingButton, OnboardingStepFrame } from "../components/OnboardingStepFrame";
import { ProjectCard } from "../components/ProjectCard";

interface ProjectSelectionStepProps {
  onBack: () => void;
  onComplete: () => void;
}

export function ProjectSelectionStep({ onBack, onComplete }: ProjectSelectionStepProps) {
  const projectsQuery = useRecentProjects();
  const addRepoMutation = useAddRepo();
  const [selectedPaths, setSelectedPaths] = useState<Set<string>>(new Set());
  const [cloneUrl, setCloneUrl] = useState("");
  const [cloneError, setCloneError] = useState<string | null>(null);
  const [finishError, setFinishError] = useState<string | null>(null);
  const [finishing, setFinishing] = useState(false);

  const projects = projectsQuery.data?.projects ?? [];
  const trimmedCloneUrl = cloneUrl.trim();

  const parsedClonePreview = useMemo(() => {
    if (!trimmedCloneUrl) return null;
    const parsed = parseCloneAddress(trimmedCloneUrl);
    return parsed.ok ? parsed.address : null;
  }, [trimmedCloneUrl]);

  const toggleProject = useCallback((projectPath: string) => {
    setSelectedPaths((prev) => {
      const next = new Set(prev);
      if (next.has(projectPath)) {
        next.delete(projectPath);
      } else {
        next.add(projectPath);
      }
      return next;
    });
  }, []);

  async function completeOnboarding(pendingCloneUrl?: string): Promise<boolean> {
    try {
      const runtime = getRuntimeClient();
      await runtime.call(api.saveSetting, { key: "onboarding_completed", value: true });
      if (pendingCloneUrl) {
        uiActions.requestClone({ url: pendingCloneUrl });
      }
      onComplete();
      return true;
    } catch (error) {
      setFinishError(`Couldn’t finish setup. ${getErrorMessage(error)}`);
      return false;
    }
  }

  async function handleFinish() {
    if (finishing) return;
    setFinishError(null);

    if (trimmedCloneUrl) {
      const parsed = parseCloneAddress(trimmedCloneUrl);
      if (!parsed.ok) {
        setCloneError(parsed.reason);
        return;
      }
    }

    setCloneError(null);
    setFinishing(true);
    try {
      if (selectedPaths.size > 0) {
        const results = await Promise.allSettled(
          [...selectedPaths].map((projectPath) => addRepoMutation.mutateAsync(projectPath))
        );

        let added = 0;
        let alreadyPresent = 0;
        let failed = 0;

        for (const result of results) {
          if (result.status === "fulfilled") {
            added += 1;
            continue;
          }

          const conflictKind = classifyCloneConflict(getErrorMessage(result.reason));
          if (conflictKind === "already_cloned") {
            alreadyPresent += 1;
          } else {
            failed += 1;
          }
        }

        const succeeded = added + alreadyPresent;
        if (succeeded === 0 && !trimmedCloneUrl) {
          toast.error("Couldn’t add any of the selected projects.");
          return;
        }

        if (failed > 0) {
          const parts: string[] = [];
          if (added > 0) {
            parts.push(`Added ${added} project${added > 1 ? "s" : ""}`);
          }
          if (alreadyPresent > 0) {
            parts.push(`${alreadyPresent} already in Deus`);
          }
          toast.error(
            parts.length > 0
              ? `${parts.join(", ")}, but ${failed} failed.`
              : `Couldn’t add ${failed} selected project${failed > 1 ? "s" : ""}.`
          );
        }
      }

      await completeOnboarding(trimmedCloneUrl || undefined);
    } finally {
      setFinishing(false);
    }
  }

  async function handleBrowse() {
    if (finishing) return;
    setFinishError(null);
    try {
      const folderPath = await native.dialog.pickFolder();
      if (!folderPath) return;
      setFinishing(true);
      try {
        await addRepoMutation.mutateAsync(folderPath);
      } catch (error) {
        const message = getErrorMessage(error);
        const conflictKind = classifyCloneConflict(message);

        if (conflictKind === "already_cloned") {
          toast.success("That project is already in Deus.");
        } else if (conflictKind === "non_git_target") {
          toast.error("Couldn’t add that folder. Make sure it’s a git repository.");
          return;
        } else {
          toast.error(`Couldn’t add that folder: ${message}`);
          return;
        }
      }

      await completeOnboarding();
    } catch (error) {
      console.error("[Onboarding] Browse/add repo failed:", error);
      toast.error(`Couldn’t open folder picker: ${getErrorMessage(error)}`);
    } finally {
      setFinishing(false);
    }
  }

  const hasSelection = selectedPaths.size > 0;
  const hasClone = trimmedCloneUrl.length > 0;
  const primaryLabel =
    hasSelection && hasClone
      ? "Add & clone"
      : hasClone
        ? "Clone & finish"
        : hasSelection
          ? "Add & finish"
          : "Skip for now";

  return (
    <OnboardingStepFrame
      title="Pick or clone a project"
      description="Add local repositories to get started, or clone one straight into your workspace."
      error={finishError}
      onBack={onBack}
      backDisabled={finishing}
      footerRight={
        <div className="flex items-center gap-2.5">
          {capabilities.nativeFolderPicker && (
            <OnboardingButton
              variant="outline"
              onClick={() => void handleBrowse()}
              disabled={finishing}
            >
              Browse Folder
            </OnboardingButton>
          )}
          <OnboardingButton
            variant={hasSelection || hasClone ? "primary" : "secondary"}
            onClick={() => void handleFinish()}
            disabled={finishing}
          >
            {finishing ? <Loader2 className="h-4 w-4 animate-spin" /> : primaryLabel}
          </OnboardingButton>
        </div>
      }
    >
      <div className="flex flex-col gap-4">
        <section className="flex flex-col gap-2">
          <h3 className="text-onboarding-foreground/40 px-0.5 text-[11px] font-medium tracking-wider uppercase">
            Detected projects
          </h3>

          {projectsQuery.isLoading ? (
            <div className="bg-onboarding-foreground/[0.03] flex items-center justify-center rounded-xl py-8">
              <Loader2 className="text-onboarding-foreground/30 h-5 w-5 animate-spin" />
            </div>
          ) : projectsQuery.isError ? (
            <div
              role="alert"
              className="bg-onboarding-foreground/[0.03] space-y-2.5 rounded-xl px-4 py-5 text-center"
            >
              <p className="text-onboarding-foreground/65 text-sm">
                Couldn’t load recent projects. You can try again or clone a repo below.
              </p>
              <OnboardingButton
                variant="secondary"
                compact
                onClick={() => void projectsQuery.refetch()}
                disabled={projectsQuery.isFetching}
              >
                Try again
              </OnboardingButton>
            </div>
          ) : projects.length === 0 ? (
            <div className="bg-onboarding-foreground/[0.03] flex flex-col items-center gap-2 rounded-xl py-6 text-center">
              <FolderOpen className="text-onboarding-foreground/25 h-6 w-6" />
              <p className="text-onboarding-foreground/45 text-xs">
                No recent git repositories found on this computer.
              </p>
            </div>
          ) : (
            <div className="max-h-[216px] space-y-1.5 overflow-y-auto pr-1">
              {projects.map((project) => (
                <ProjectCard
                  key={`${project.source}:${project.path}`}
                  project={project}
                  selected={selectedPaths.has(project.path)}
                  onToggle={toggleProject}
                  disabled={finishing}
                />
              ))}
            </div>
          )}
        </section>

        <section className="flex flex-col gap-2">
          <div className="flex items-center justify-between px-0.5">
            <label
              htmlFor="onboarding-clone-url"
              className="text-onboarding-foreground/40 text-[11px] font-medium tracking-wider uppercase"
            >
              Clone a repository
            </label>
            <span className="text-onboarding-foreground/30 text-[11px]">
              owner/repo, HTTPS, or SSH
            </span>
          </div>

          <div className="bg-onboarding-foreground/[0.04] border-onboarding-foreground/10 focus-within:border-onboarding-foreground/25 flex items-center gap-2.5 rounded-xl border px-3.5 transition-colors">
            <GitBranch className="text-onboarding-foreground/35 size-4 shrink-0" />
            <input
              id="onboarding-clone-url"
              type="text"
              value={cloneUrl}
              onChange={(event) => {
                setCloneUrl(event.target.value);
                if (cloneError) setCloneError(null);
              }}
              onKeyDown={(event) => {
                if (event.key === "Enter" && trimmedCloneUrl && !finishing) {
                  void handleFinish();
                }
              }}
              disabled={finishing}
              placeholder="owner/repo or https://github.com/owner/repo"
              autoComplete="off"
              spellCheck={false}
              className="text-onboarding-foreground placeholder:text-onboarding-foreground/30 h-10 w-full bg-transparent text-sm outline-none"
            />
          </div>

          {cloneError ? (
            <div role="alert" className="text-destructive flex items-start gap-2 px-1 text-xs">
              <AlertCircle className="mt-0.5 size-3.5 shrink-0" />
              <span>{cloneError}</span>
            </div>
          ) : parsedClonePreview ? (
            <p className="text-onboarding-foreground/45 truncate px-1 font-mono text-[11px]">
              Clones into ~/Developer/{parsedClonePreview.name}
            </p>
          ) : null}
        </section>
      </div>
    </OnboardingStepFrame>
  );
}
