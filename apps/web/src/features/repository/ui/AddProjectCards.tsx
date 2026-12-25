import { FolderGit2, FolderOpen, GitBranch } from "lucide-react";
import { GitHubIcon } from "@/shared/components/icons/GitHubIcon";
import type { AddProjectAction } from "../lib/addProject";

export type AddProjectHandlers = Partial<Record<AddProjectAction, () => void>>;

export const ADD_PROJECT: Record<
  AddProjectAction,
  { icon: typeof FolderOpen; title: string; hint: string; link: string }
> = {
  "open-local": {
    icon: FolderOpen,
    title: "Open a local project",
    hint: "Browse your filesystem for an existing codebase",
    link: "Open local project",
  },
  clone: {
    icon: GitBranch,
    title: "Clone from GitHub",
    hint: "Paste a repository URL or search your GitHub repos",
    link: "Clone from GitHub",
  },
  "start-new": {
    icon: FolderGit2,
    title: "Start a new project",
    hint: "Create a project from scratch or a template",
    link: "Start new project",
  },
  "add-from-github": {
    icon: GitHubIcon as typeof FolderOpen,
    title: "Add from GitHub",
    hint: "A repository to work on in the cloud, without cloning it here",
    link: "Add from GitHub",
  },
};

/** The ways to add a project, where there is none yet: Home and a new board. */
export function AddProjectCards({
  actions,
  handlers,
}: {
  actions: AddProjectAction[];
  handlers: AddProjectHandlers;
}) {
  return (
    <div className="border-border-subtle bg-bg-elevated/60 overflow-hidden rounded-xl border">
      {actions.map((action, index) => {
        const { icon: Icon, title, hint } = ADD_PROJECT[action];
        return (
          <div key={action}>
            {index > 0 && <div className="border-border-subtle/50 mx-4 border-t" />}
            <button
              type="button"
              onClick={handlers[action]}
              className="hover:bg-bg-raised/40 flex w-full items-start gap-3.5 px-4 py-3.5 text-left transition-colors"
            >
              <div className="bg-bg-muted mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-lg">
                <Icon className="text-text-tertiary h-4 w-4" />
              </div>
              <div>
                <h3 className="text-text-primary text-sm font-medium">{title}</h3>
                <p className="text-text-muted mt-0.5 text-xs">{hint}</p>
              </div>
            </button>
          </div>
        );
      })}
    </div>
  );
}
