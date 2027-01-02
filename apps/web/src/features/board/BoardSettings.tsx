import type { ReactNode } from "react";
import { Folder } from "lucide-react";
import { api } from "@shared/api";
import { BOARD_BODY_LIMIT, type BoardDetail } from "@shared/boards";
import { TitleSchema } from "@shared/title";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { useArchiveWorkspace } from "@/features/workspace/api";
import { useRuntimeClient } from "@/platform/ws/useRuntimeClient";
import { isImeComposing } from "@/shared/lib/keyboard";
import { useSavedWords, type SavedWords } from "./savedWords";

function SavedField({
  label,
  hint,
  multiline,
  id,
  saved,
  issue,
  write,
  ...input
}: SavedWords & {
  label: string;
  hint: ReactNode;
  multiline?: boolean;
  disabled: boolean;
  placeholder?: string;
}) {
  const { problem, ...words } = useSavedWords({ id, saved, issue, write });
  const field = {
    ...input,
    ...words,
    id,
    "aria-invalid": !!problem,
    "aria-describedby": id + "-hint",
  };
  return (
    <div className="flex flex-col gap-2">
      <Label htmlFor={id}>{label}</Label>
      {multiline ? (
        <Textarea {...field} className="min-h-24" />
      ) : (
        <Input
          {...field}
          onKeyDown={(event) => {
            if (event.key === "Enter" && !isImeComposing(event)) event.currentTarget.blur();
          }}
        />
      )}
      <p id={id + "-hint"} className="text-text-muted text-xs">
        {problem || hint}
      </p>
    </div>
  );
}

const nameIssue = (name: string) => TitleSchema.safeParse(name).error?.issues[0]?.message;

const instructionsIssue = (words: string) => {
  const over = words.trim().length - BOARD_BODY_LIMIT;
  return over > 0
    ? `Too long by ${over} ${over === 1 ? "character" : "characters"}, so it is not saved.`
    : undefined;
};

export function BoardSettings({ board }: { board: BoardDetail }) {
  const runtime = useRuntimeClient();
  const archive = useArchiveWorkspace();
  const boardId = board.id;
  const disabled = !!board.read_only;
  return (
    <div className="flex flex-col gap-6 p-4">
      <SavedField
        id={`name:${boardId}`}
        label="Name"
        saved={board.name}
        issue={nameIssue}
        write={(name) => runtime.call(api.renameBoard, { boardId, name })}
        hint={
          <span className="flex items-center gap-1">
            <Folder aria-hidden size={12} className="shrink-0" />
            <span className="truncate">{board.project_name}</span>
          </span>
        }
        disabled={disabled}
      />
      <SavedField
        multiline
        id={`instructions:${boardId}`}
        label="Instructions"
        saved={board.instructions}
        issue={instructionsIssue}
        write={(instructions) => runtime.call(api.setBoardInstructions, { boardId, instructions })}
        hint="The coordinator follows these on every task."
        disabled={disabled}
        placeholder={"Ask me before you merge.\nRun three workers at most."}
      />
      {!disabled && (
        <div className="border-border-subtle flex items-center justify-between gap-3 border-t pt-4">
          <p className="text-text-muted text-xs">Hides the board. Its workspaces stay.</p>
          <Button
            type="button"
            variant="outline"
            size="xs"
            className="shrink-0 pointer-coarse:min-h-11"
            onClick={() => void archive(board.workspace_id)}
          >
            Archive board
          </Button>
        </div>
      )}
    </div>
  );
}
