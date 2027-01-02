import { forwardRef, useRef, useState, type ReactNode } from "react";
import { ChevronRight, GitBranch, Network } from "lucide-react";
import type { BoardDetail } from "@shared/boards";
import type { WorkspaceStatus } from "@shared/enums";
import { getWorkspaceDisplayName } from "@shared/lib/workspace-name";
import { Button } from "@/components/ui/button";
import { Glide } from "@/components/ui/glide";
import { WORKFLOW_STATUS_CONFIG } from "@/features/sidebar/lib/status";
import { WorkspaceActionsProvider } from "@/features/sidebar/ui/WorkspaceActions";
import { WorkspaceMenu } from "@/features/sidebar/ui/WorkspaceMenu";
import { useArchiveWorkspace, usePRStatus } from "@/features/workspace/api";
import { showWorkspace } from "@/features/workspace/lib/openWorkspace";
import { canArchive } from "@/features/workspace/lib/startState";
import type { Workspace } from "@/features/workspace/types";
import { cn } from "@/shared/lib/utils";
import { openCoordinator } from "./chatLink";
import { questionCount, waitingByWorkspace } from "./questions";
import { useWorkspaceMark } from "./WorkspaceChip";
import { byStatus, isFinished, useBoardWorkspaces, useCoordinatorWorking } from "./workspaces";

type Subject = BoardDetail["workspaces"][string];

/** A row of the list. Work that goes on has a second line on how it stands. */
const Row = forwardRef<
  HTMLButtonElement,
  {
    icon: ReactNode;
    name: string;
    words?: ReactNode;
    pr?: Subject["pr"];
    /** Absent when there is nothing to open. */
    onOpen?: () => void;
  }
>(function Row({ icon, name, words, pr, onOpen }, ref) {
  return (
    <div data-row={onOpen && ""} className="relative">
      <button
        ref={ref}
        type="button"
        disabled={!onOpen}
        onClick={onOpen}
        className={cn(
          "control-interaction flex w-full gap-2.5 rounded-lg px-2 text-left pointer-coarse:min-h-11",
          words ? "items-start py-2" : "items-center py-1.5",
          pr && "pr-14"
        )}
      >
        <span className="text-text-muted grid h-4.5 w-4 shrink-0 place-items-center [&>svg]:size-3.5">
          {icon}
        </span>
        <span className="min-w-0 flex-1">
          <span
            className={cn(
              "block truncate leading-4.5",
              words ? "text-foreground text-base" : "text-text-secondary text-sm"
            )}
          >
            {name}
          </span>
          {words && <span className="text-text-muted mt-0.5 block truncate text-xs">{words}</span>}
        </span>
      </button>
      {pr && (
        <a
          href={pr.url}
          target="_blank"
          rel="noopener noreferrer"
          aria-label={`Pull request #${pr.number}`}
          className={cn(
            "control-interaction text-text-muted hover:text-foreground absolute right-2 rounded-sm text-xs leading-4.5 tabular-nums hover:underline pointer-coarse:after:absolute pointer-coarse:after:-inset-2.5",
            words ? "top-2" : "inset-y-0 my-auto h-4.5"
          )}
        >
          #{pr.number}
        </a>
      )}
    </div>
  );
});

/** Rows with one hover fill between them. Each list has its own, so a heading never leaves a row lit. */
const Rows = ({ children }: { children: ReactNode }) => (
  <div className="relative isolate">
    <Glide rows="[data-row]" className="bg-control-hover rounded-lg" />
    {children}
  </div>
);

const Count = ({ children }: { children: number }) => (
  <span className="ml-1 font-normal tabular-nums">{children}</span>
);

function Worker({
  workspace,
  pr,
  questions,
}: Pick<Subject, "pr"> & { workspace: Workspace; questions?: number }) {
  const rowRef = useRef<HTMLButtonElement>(null);
  const { icon, label } = useWorkspaceMark(workspace);
  // Checks end and pull requests merge while no chat works, so what is in review is asked of GitHub.
  usePRStatus(workspace.status === "in-review" ? workspace : null);
  const open = () => showWorkspace(workspace.id);
  return (
    <WorkspaceMenu
      workspace={workspace}
      isActive={false}
      rowRef={rowRef}
      onOpenWorkspace={open}
      trigger={
        <div>
          <Row
            ref={rowRef}
            icon={icon}
            name={getWorkspaceDisplayName(workspace)}
            words={
              (questions || !isFinished(workspace.status)) && (
                <>
                  {questions && (
                    <span className="text-warning font-medium">{questionCount(questions)} · </span>
                  )}
                  {label}
                </>
              )
            }
            pr={pr}
            onOpen={open}
          />
        </div>
      }
    />
  );
}

/** The workspaces with one status. What is finished in it can be put away together. */
function Group({
  status,
  rows,
  board,
  waiting,
}: {
  status: WorkspaceStatus;
  rows: Workspace[];
  board: BoardDetail;
  /** How many questions wait, by workspace. */
  waiting: ReadonlyMap<string, number>;
}) {
  const archive = useArchiveWorkspace(status);
  const finished = isFinished(status) ? rows.filter(canArchive) : [];
  const { label } = WORKFLOW_STATUS_CONFIG[status];
  return (
    <section aria-label={label}>
      <div className="flex min-h-7 items-center justify-between gap-2 px-2">
        <h3 className="text-text-muted text-xs font-medium">
          {label}
          <Count>{rows.length}</Count>
        </h3>
        {finished.length > 0 && (
          <Button
            type="button"
            variant="ghost"
            size="xs"
            className="text-text-muted hover:text-foreground -mr-2 h-6 px-2 text-xs pointer-coarse:min-h-11"
            onClick={() => void archive(...finished.map(({ id }) => id))}
          >
            Archive all
          </Button>
        )}
      </div>
      <Rows>
        {rows.map((workspace) => (
          <Worker
            key={workspace.id}
            workspace={workspace}
            pr={board.workspaces[workspace.id]!.pr}
            questions={waiting.get(workspace.id)}
          />
        ))}
      </Rows>
    </section>
  );
}

/** Folded until the person asks. An archived workspace opens nothing, but its pull request does. */
function Archived({ workspaces }: { workspaces: [id: string, Subject][] }) {
  const [open, setOpen] = useState(false);
  return (
    <section aria-label="Archived">
      <h3 className="text-text-muted text-xs font-medium">
        <button
          type="button"
          aria-expanded={open}
          onClick={() => setOpen(!open)}
          className="control-interaction hover:text-text-secondary flex min-h-7 w-full items-center rounded-lg px-2 text-left pointer-coarse:min-h-11"
        >
          Archived
          <Count>{workspaces.length}</Count>
          <ChevronRight
            aria-hidden
            size={13}
            className={cn("ml-1 transition-transform", open && "rotate-90")}
          />
        </button>
      </h3>
      {open &&
        workspaces.map(([id, { name, pr }]) => (
          <Row key={id} icon={<GitBranch aria-hidden />} name={name} pr={pr} />
        ))}
    </section>
  );
}

/** The coordinator, then what it started or posted about: by status, and last what was put away. */
export function BoardWorkspaceList({ board }: { board: BoardDetail }) {
  const working = useCoordinatorWorking(board);
  const waiting = waitingByWorkspace(board);
  const subjects = Object.entries(board.workspaces);
  const archived = subjects.filter(([, subject]) => subject.archived);
  const groups = byStatus(useBoardWorkspaces(subjects.map(([id]) => id)));
  return (
    <WorkspaceActionsProvider>
      <div className="flex flex-col gap-4 px-2 pt-3">
        <Rows>
          <Row
            icon={<Network aria-hidden />}
            name="Coordinator"
            words={!board.read_only && (working ? "Working" : "Idle")}
            onOpen={board.read_only ? undefined : () => openCoordinator(board)}
          />
        </Rows>
        {!subjects.length && (
          <p className="text-text-muted px-2 text-sm">
            No workspaces yet. The coordinator starts one for each task.
          </p>
        )}
        {groups.map((group) => (
          <Group key={group.status} {...group} board={board} waiting={waiting} />
        ))}
        {archived.length > 0 && <Archived workspaces={archived} />}
      </div>
    </WorkspaceActionsProvider>
  );
}
