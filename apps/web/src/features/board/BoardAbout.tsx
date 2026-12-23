import { useEffect, useId, useRef, useState } from "react";
import { useMutation, useMutationState } from "@tanstack/react-query";
import { ArrowLeft, Folder, Pencil, X } from "lucide-react";
import { toast } from "sonner";
import { api } from "@shared/api";
import type { InputOf } from "@shared/api/op";
import { defaultBoardModels } from "@shared/board-models";
import { boardReadOnlyReason, channelName, type BoardDetail } from "@shared/boards";
import { getErrorMessage } from "@shared/lib/errors";
import { Button } from "@/components/ui/button";
import { Glide } from "@/components/ui/glide";
import { Label } from "@/components/ui/label";
import { useRuntimeClient } from "@/platform/ws/useRuntimeClient";
import { RenameDialog } from "@/shared/components/RenameDialog";
import { cn } from "@/shared/lib/utils";
import { BoardAvatar } from "./BoardAvatar";
import { BoardChatLink } from "./BoardChatLink";
import { CoordinatorModelField, useBoardModelLists, WorkerModels } from "./BoardModels";
import { waitingByWorkspace } from "./questions";
import { fewWorkers } from "./sidebar";
import { BoardWorkspaceRow } from "./WorkspaceChip";

const heading = "text-foreground text-sm font-medium";

type Models = InputOf<typeof api.updateBoardModels>;

/** The board's models with the writes still on their way, and how to change them. */
export function useBoardModels(board: BoardDetail) {
  const runtime = useRuntimeClient();
  const mutationKey = [api.updateBoardModels.name, board.id];
  const { mutate } = useMutation({
    mutationKey,
    // One at a time, in the order they were made.
    scope: { id: mutationKey.join(":") },
    mutationFn: (models: Models) => runtime.call(api.updateBoardModels, models),
    onError: (error) => toast.error(getErrorMessage(error), { id: mutationKey.join(":") }),
  });
  // Each write carries both choices, so the newest is what the board will have.
  const pending = useMutationState({
    filters: { mutationKey, status: "pending" },
    select: ({ state }) => state.variables as Models,
  }).at(-1);
  return {
    coordinatorModel: pending?.coordinatorModel ?? board.coordinator_model,
    workerModels: pending?.workerModels ?? board.worker_models ?? [],
    save: (models: Omit<Models, "boardId">) => mutate({ boardId: board.id, ...models }),
  };
}

/** The workspaces the board reports on, in the order it lists them. */
function Workspaces({ board }: { board: BoardDetail }) {
  const id = useId();
  const [all, showAll] = useState(false);
  const waiting = waitingByWorkspace(board);
  const workspaces = Object.entries(board.workspaces);
  if (!workspaces.length) return null;
  const many = workspaces.length > 6;
  const shown = many && !all ? fewWorkers(workspaces, ([id]) => waiting.has(id)) : workspaces;
  return (
    <section aria-labelledby={id}>
      <div className="mb-1 flex items-baseline justify-between">
        <h3 id={id} className={heading}>
          Workspaces
        </h3>
        <span className="text-text-secondary text-xs tabular-nums">{workspaces.length}</span>
      </div>
      <div className="relative isolate -mx-2">
        <Glide rows="button:enabled" className="bg-control-hover rounded-lg" />
        {shown.map(([id, { name, archived }]) => (
          <BoardWorkspaceRow
            key={id}
            workspaceId={id}
            name={name}
            archived={archived}
            questions={waiting.get(id)}
          />
        ))}
        {many && (
          <button
            type="button"
            aria-expanded={all}
            onClick={() => showAll(!all)}
            className="control-interaction text-text-muted w-full rounded-lg px-2 py-1.5 text-left text-sm pointer-coarse:min-h-11"
          >
            {all ? "Show fewer" : `Show all ${workspaces.length}`}
          </button>
        )}
      </div>
    </section>
  );
}

/** Everything about the board: its coordinator, workspaces and models. A model is saved as it is chosen. */
export function BoardAbout({
  board,
  overThread,
  mobile,
  onClose,
}: {
  board: BoardDetail;
  overThread: boolean;
  mobile: boolean;
  onClose: () => void;
}) {
  const id = useId();
  const panel = useRef<HTMLElement>(null);
  const rename = useRef<HTMLButtonElement>(null);
  const [renaming, setRenaming] = useState(false);
  const lists = useBoardModelLists(board.workspace_id);
  const { coordinatorModel, workerModels, save } = useBoardModels(board);
  // A board that takes no writes shows its models and changes none. Its buttons dim with it, not twice.
  const models = {
    disabled: !!board.read_only,
    className: "min-w-0 disabled:opacity-60 [&_:disabled]:opacity-100",
  };
  useEffect(() => panel.current?.focus({ preventScroll: true }), []);

  return (
    <aside
      ref={panel}
      tabIndex={-1}
      aria-label="About this board"
      className={cn(
        "bg-bg-surface flex h-full flex-col outline-none",
        !mobile && "border-border-subtle border-l"
      )}
    >
      <header className="border-border-subtle flex h-11 shrink-0 items-center gap-2 border-b px-2 md:px-4">
        {(overThread || mobile) && (
          <button
            type="button"
            aria-label={overThread ? "Back to thread" : "Back to channel"}
            className="control-interaction text-text-secondary hover:bg-control-hover hover:text-foreground -ml-1 flex h-8 min-w-8 shrink-0 items-center justify-center gap-1.5 rounded-md px-2 text-sm md:-ml-2 pointer-coarse:h-11 pointer-coarse:min-w-11"
            onClick={onClose}
          >
            <ArrowLeft aria-hidden size={16} />
            {overThread && "Thread"}
          </button>
        )}
        <h2 className="text-foreground min-w-0 truncate text-base font-semibold">
          About this board
        </h2>
        {!overThread && !mobile && (
          <button
            type="button"
            aria-label="Close"
            className="control-interaction hover:bg-control-hover -mr-1 ml-auto grid size-8 shrink-0 place-items-center rounded-md md:-mr-2 pointer-coarse:size-11"
            onClick={onClose}
          >
            <X size={16} />
          </button>
        )}
      </header>
      <div className="flex min-h-0 flex-1 flex-col gap-6 overflow-y-auto px-3 pt-4 pb-[max(1rem,env(safe-area-inset-bottom))] md:px-4">
        {board.read_only && (
          <p role="status" className="text-text-secondary text-xs">
            {boardReadOnlyReason[board.read_only]}
          </p>
        )}
        <div className="flex items-center gap-2.5">
          <BoardAvatar kind="bot" board={board} />
          <div className="min-w-0 flex-1">
            <p className="text-foreground text-base font-semibold wrap-anywhere">
              # {channelName(board.name)}
            </p>
            <p className="text-text-muted flex items-center gap-1 text-xs">
              <Folder aria-hidden size={12} className="shrink-0" />
              <span className="truncate">{board.project_name}</span>
            </p>
          </div>
          {!board.read_only && (
            <Button
              ref={rename}
              type="button"
              variant="ghost"
              size="xs"
              onClick={() => setRenaming(true)}
              className="text-text-muted hover:text-text-primary -mr-2 shrink-0 pointer-coarse:h-11"
            >
              <Pencil className="size-3" aria-hidden />
              Rename
            </Button>
          )}
        </div>
        <section aria-labelledby={id + "coordinator"}>
          <h3 id={id + "coordinator"} className={cn(heading, "mb-1")}>
            Coordinator
          </h3>
          <BoardWorkspaceRow
            workspaceId={board.workspace_id}
            name={board.coordinator_name}
            archived={board.read_only === "archived"}
            className="enabled:hover:bg-control-hover -mx-2 w-[calc(100%+1rem)]"
          />
          {!board.read_only && board.delivery_session_id && (
            <p className="text-text-secondary mt-1 flex items-center justify-between gap-3 text-xs">
              <span className="shrink-0">Your messages go to</span>
              <span className="truncate">
                <BoardChatLink board={board} recipient={board} />
              </span>
            </p>
          )}
        </section>
        <Workspaces board={board} />
        <fieldset {...models}>
          <Label htmlFor={id} className="mb-2">
            Coordinator model
          </Label>
          <CoordinatorModelField
            id={id}
            lists={lists}
            value={coordinatorModel}
            placeholder="Set by its chat"
            onChange={(value) =>
              save({
                coordinatorModel: value,
                // An older board gets its first workers with its first coordinator model.
                workerModels: workerModels.length
                  ? workerModels
                  : defaultBoardModels(lists).workerModels,
              })
            }
          />
          {!board.read_only && (
            <p className="text-text-secondary mt-1.5 text-xs">
              {coordinatorModel
                ? "Used from your next message."
                : "This board follows its coordinator chat until you choose a model."}
            </p>
          )}
        </fieldset>
        {coordinatorModel && (
          <fieldset {...models}>
            <p id={id + "workers"} className="mb-2 text-sm leading-none font-medium">
              Worker models
            </p>
            <WorkerModels
              labelledBy={id + "workers"}
              keepOne
              lists={lists}
              selected={workerModels}
              onChange={(models) => save({ coordinatorModel, workerModels: models })}
            />
            {!board.read_only && (
              <p className="text-text-secondary mt-1.5 text-xs">
                The coordinator picks one for each new worker. Existing workers keep theirs.
              </p>
            )}
          </fieldset>
        )}
      </div>
      <RenameDialog
        open={renaming}
        onOpenChange={setRenaming}
        target={{ kind: "board", id: board.id }}
        initialValue={board.name}
        currentTitle={board.name}
        getReturnFocusElement={() => rename.current}
      />
    </aside>
  );
}
