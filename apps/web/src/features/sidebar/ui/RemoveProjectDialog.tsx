import { useQuery } from "@tanstack/react-query";
import { Archive, Trash2 } from "lucide-react";
import { api } from "@shared/api";
import type { OutputOf } from "@shared/api/op";
import { getErrorMessage } from "@shared/lib/errors";
import { Button } from "@/components/ui/button";
import {
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { useRemoveRepo } from "@/features/repository/api";
import { useArchiveRepoWorkspaces } from "@/features/workspace/api/workspace.queries";
import { call } from "@/platform/ws";
import { cn } from "@/shared/lib/utils";
import { abbreviatePath } from "@/shared/lib/formatters";

interface Props {
  repoId: string;
  name: string;
}

export function RemoveProjectButton({
  name,
  disabledReason,
}: {
  name: string;
  disabledReason?: string;
}) {
  const button = (
    <button
      type="button"
      aria-label={`Remove ${name} from Deus`}
      aria-disabled={disabledReason ? true : undefined}
      aria-description={disabledReason}
      onClick={(event) => event.stopPropagation()}
      className={cn(
        "control-interaction flex items-center justify-center rounded-lg pointer-coarse:-my-1.5 pointer-coarse:size-7",
        disabledReason
          ? "text-text-disabled cursor-not-allowed"
          : "text-text-muted hover:text-text-tertiary cursor-pointer [&_*]:cursor-pointer"
      )}
    >
      <Trash2 className="h-4 w-4" />
    </button>
  );
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <DialogTrigger asChild>{button}</DialogTrigger>
      </TooltipTrigger>
      <TooltipContent side="bottom" className="max-w-xs">
        {disabledReason ?? "Remove project"}
      </TooltipContent>
    </Tooltip>
  );
}

export function RemoveProjectDialog(props: Props) {
  return (
    <DialogContent className="sm:max-w-sm">
      <RemovalConfirmation {...props} />
    </DialogContent>
  );
}

function RemovalConfirmation({ repoId, name }: Props) {
  const preview = useQuery({
    queryKey: [api.repoRemoval.name, repoId],
    queryFn: () => call(api.repoRemoval, { repoId, includeOpen: true }),
    refetchOnMount: "always",
    retry: false,
  });
  const archive = useArchiveRepoWorkspaces(repoId);
  const remove = useRemoveRepo();
  const details = preview.isSuccess && !preview.isFetching ? preview.data : undefined;
  const statusText = preview.isError ? getErrorMessage(preview.error) : "Checking this project…";
  const busy = archive.isPending || remove.isPending;

  return (
    <>
      <DialogHeader>
        <DialogTitle className="pr-4 wrap-anywhere">Remove {name} from Deus?</DialogTitle>
        <DialogDescription asChild>
          <div className="space-y-2 wrap-anywhere" aria-live="polite">
            {details?.step === "archive" ? (
              <p>
                {details.workspaceIds.length === 1
                  ? "Archive the open local workspace first. It will stay archived if you cancel removal."
                  : `Archive the ${details.workspaceIds.length} open local workspaces first. They will stay archived if you cancel removal.`}
              </p>
            ) : details ? (
              <RemovalDescription {...details} />
            ) : (
              statusText
            )}
          </div>
        </DialogDescription>
      </DialogHeader>
      <DialogFooter>
        <DialogClose asChild>
          <Button variant="outline" size="sm" disabled={busy}>
            Cancel
          </Button>
        </DialogClose>
        {details?.step === "archive" ? (
          <Button size="sm" disabled={busy} onClick={() => archive.mutate(details.workspaceIds)}>
            <Archive />
            {archive.isPending
              ? "Archiving…"
              : details.workspaceIds.length === 1
                ? "Archive workspace"
                : "Archive workspaces"}
          </Button>
        ) : (
          details && (
            <Button
              variant="destructive"
              size="sm"
              disabled={busy}
              onClick={() => remove.mutate({ repoId, confirmed: details })}
            >
              Remove
            </Button>
          )
        )}
      </DialogFooter>
    </>
  );
}

function RemovalDescription({
  rootPath,
  folderExists,
  counts,
}: Extract<OutputOf<typeof api.repoRemoval>, { step: "remove" }>) {
  const { archivedWorkspaces, chats, automations, artifacts } = counts;
  return (
    <>
      <p>
        {archivedWorkspaces === 0
          ? "This project has no workspaces or chats."
          : `This permanently deletes ${archivedWorkspaces} archived workspace${archivedWorkspaces === 1 ? "" : "s"} and ${chats} chat${chats === 1 ? "" : "s"} from Deus, including any boards owned by those workspaces.`}
      </p>
      {artifacts > 0 && (
        <p>
          This also deletes {artifacts} published artifact{artifacts === 1 ? "" : "s"}, including
          version history and comments.
        </p>
      )}
      {automations > 0 && (
        <p>
          Deus unlinks {automations} {automations === 1 ? "automation" : "automations"} from this
          project. {automations === 1 ? "Its schedule" : "Their schedules"} and run history stay on
          Deus Cloud.
        </p>
      )}
      <p>
        {!rootPath
          ? "The repository stays on GitHub."
          : folderExists === false
            ? `Deus can’t find the project folder at ${abbreviatePath(rootPath)}.`
            : `The folder ${abbreviatePath(rootPath)}, its checkouts and its Git branches stay on disk.`}
      </p>
    </>
  );
}
