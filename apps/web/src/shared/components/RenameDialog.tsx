import { useEffect, useId, useRef, useState, type FormEvent, type RefObject } from "react";
import { match } from "ts-pattern";
import { channelName } from "@shared/boards";
import { getErrorMessage } from "@shared/lib/errors";
import { TITLE_MAX_LENGTH } from "@shared/title";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { getRuntimeClient } from "@/platform/ws";
import { checkRename, saveRename, type RenameTarget } from "@/shared/lib/rename";
import { cn } from "@/shared/lib/utils";

interface RenameDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  target: RenameTarget | null;
  /** Visible name pre-filled and selected when the dialog opens. */
  initialValue: string;
  /** Stored explicit title (null/undefined when showing a fallback slug or sequence label). */
  currentTitle?: string | null;
  /** Element to restore keyboard focus to once the dialog closes. */
  getReturnFocusElement?: () => HTMLElement | null | undefined;
}

export function RenameDialog({
  open,
  onOpenChange,
  target,
  initialValue,
  currentTitle,
  getReturnFocusElement,
}: RenameDialogProps) {
  const [prevOpen, setPrevOpen] = useState(open);
  const [openCycle, setOpenCycle] = useState(0);
  if (open !== prevOpen) {
    setPrevOpen(open);
    if (open) setOpenCycle((cycle) => cycle + 1);
  }

  const inputRef = useRef<HTMLInputElement>(null);

  if (!target) return null;

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        className="sm:max-w-sm"
        onClick={(event) => event.stopPropagation()}
        onOpenAutoFocus={(event) => {
          event.preventDefault();
          inputRef.current?.focus();
          inputRef.current?.select();
        }}
        onCloseAutoFocus={(event) => {
          const element = getReturnFocusElement?.();
          if (element?.isConnected) {
            event.preventDefault();
            element.focus();
          }
        }}
      >
        <RenameForm
          key={openCycle}
          target={target}
          initialValue={initialValue}
          currentTitle={currentTitle}
          inputRef={inputRef}
          onClose={() => onOpenChange(false)}
        />
      </DialogContent>
    </Dialog>
  );
}

interface RenameFormProps {
  target: RenameTarget;
  initialValue: string;
  currentTitle?: string | null;
  inputRef: RefObject<HTMLInputElement>;
  onClose: () => void;
}

function RenameForm({ target, initialValue, currentTitle, inputRef, onClose }: RenameFormProps) {
  const [value, setValue] = useState(initialValue);
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const mountedRef = useRef(true);
  const errorId = useId();

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const copy = match(target)
    .with({ kind: "workspace" }, () => ({
      heading: "Rename workspace",
      description: "Enter a new name for this workspace.",
      label: "Workspace name",
    }))
    .with({ kind: "chat" }, () => ({
      heading: "Rename chat",
      description: "Enter a new name for this chat.",
      label: "Chat name",
    }))
    .with({ kind: "board" }, () => ({
      heading: "Rename board",
      description: "Enter a new name for this board.",
      label: "Board name",
    }))
    .exhaustive();

  const charCount = [...value.trim()].length;
  const showCount = charCount > TITLE_MAX_LENGTH - 20;
  const channelPreview = target.kind === "board" && value.trim() ? channelName(value) : null;

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (pending) return;

    const checked = checkRename(value, currentTitle);
    if (checked.status === "invalid") {
      setError(checked.error);
      inputRef.current?.focus();
      return;
    }
    if (checked.status === "unchanged") {
      onClose();
      return;
    }

    const runtime = getRuntimeClient();
    setPending(true);
    setError(null);
    try {
      await saveRename(runtime, target, checked.title);
      if (!mountedRef.current || runtime !== getRuntimeClient()) return;
      onClose();
    } catch (err) {
      if (!mountedRef.current || runtime !== getRuntimeClient()) return;
      setError(getErrorMessage(err));
      setPending(false);
      inputRef.current?.focus();
    }
  }

  return (
    <form onSubmit={handleSubmit} className="space-y-4" noValidate>
      <DialogHeader>
        <DialogTitle>{copy.heading}</DialogTitle>
        <DialogDescription className="sr-only">{copy.description}</DialogDescription>
      </DialogHeader>

      <div className="space-y-1.5">
        <Input
          ref={inputRef}
          value={value}
          onChange={(event) => {
            setValue(event.target.value);
            if (error) setError(null);
          }}
          placeholder={copy.label}
          aria-label={copy.label}
          aria-invalid={error ? true : undefined}
          aria-describedby={error ? errorId : undefined}
          disabled={pending}
          autoComplete="off"
          className="pointer-coarse:h-11"
        />
        {(error || channelPreview || showCount) && (
          <div className="flex items-start justify-between gap-2 text-xs">
            {error ? (
              <p id={errorId} role="alert" className="text-destructive">
                {error}
              </p>
            ) : channelPreview ? (
              <p className="text-text-muted min-w-0 truncate">
                Shown as <span className="text-text-secondary font-medium">#{channelPreview}</span>
              </p>
            ) : (
              <span />
            )}
            {showCount && (
              <span
                className={cn(
                  "shrink-0 tabular-nums",
                  charCount > TITLE_MAX_LENGTH ? "text-destructive" : "text-text-muted"
                )}
              >
                {charCount}/{TITLE_MAX_LENGTH}
              </span>
            )}
          </div>
        )}
      </div>

      <DialogFooter>
        <Button
          type="button"
          variant="outline"
          size="sm"
          className="pointer-coarse:h-10"
          onClick={onClose}
        >
          Cancel
        </Button>
        <Button type="submit" size="sm" className="pointer-coarse:h-10" disabled={pending}>
          {pending ? "Saving…" : "Save"}
        </Button>
      </DialogFooter>
    </form>
  );
}
