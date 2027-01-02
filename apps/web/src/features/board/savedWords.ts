import { useCallback, useEffect, useLayoutEffect, type ChangeEvent } from "react";
import { useMutation } from "@tanstack/react-query";
import { toast } from "sonner";
import { create } from "zustand";
import { getErrorMessage } from "@shared/lib/errors";

/** Words typed into a field that the board does not have yet. */
interface Draft {
  words: string;
  state: "typed" | "sent" | "refused";
  /** Why the board does not have them. */
  problem?: string;
}

/** By field. They stay when another part of the panel, or another board, takes the field away. */
const useDrafts = create<Record<string, Draft | undefined>>()(() => ({}));
const setDraft = (id: string, draft?: Draft) => useDrafts.setState({ [id]: draft });

export interface SavedWords {
  /** Names the field among every board's. */
  id: string;
  /** What the board has. */
  saved: string;
  /** Why these words cannot be saved, if they cannot. */
  issue: (words: string) => string | undefined;
  write: (words: string) => Promise<unknown>;
}

/**
 * The words of a field that saves when the person leaves it, or leaves the board with the cursor still in it.
 * Words the board does not have stay in the field and say so. Refused ones go again only when the person
 * comes back to them.
 */
export function useSavedWords({ id, saved, issue, write }: SavedWords) {
  const draft = useDrafts((drafts) => drafts[id]);
  // Words typed since have a write of their own to come, so how this one ended no longer matters.
  const isNewest = (sent: Draft) => useDrafts.getState()[id] === sent;
  const { mutate } = useMutation({
    mutationFn: ({ words }: Draft) => write(words),
    onSuccess: (_, sent) => {
      if (isNewest(sent)) setDraft(id);
    },
    onError: (error, sent) => {
      if (!isNewest(sent)) return;
      setDraft(id, { ...sent, state: "refused", problem: "Not saved." });
      toast.error(getErrorMessage(error), { id });
    },
  });
  const save = useCallback(() => {
    const draft = useDrafts.getState()[id];
    if (draft?.state !== "typed" || draft.problem) return;
    const sent: Draft = { words: draft.words.trim(), state: "sent" };
    setDraft(id, sent);
    mutate(sent);
  }, [id, mutate]);
  // A shortcut can leave the board with the cursor still here, and then there is no blur.
  useEffect(() => save, [save]);
  // The answer can be lost and not the write. Then the board has these words after all.
  const landed = draft?.state === "refused" && draft.words === saved;
  useLayoutEffect(() => {
    if (landed) setDraft(id);
  }, [id, landed]);
  return {
    problem: draft?.problem,
    value: draft?.words ?? saved,
    onChange: (event: ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) => {
      const words = event.target.value;
      setDraft(id, { words, state: "typed", problem: issue(words) });
    },
    onFocus: () => {
      if (draft?.state === "refused") setDraft(id, { words: draft.words, state: "typed" });
    },
    onBlur: save,
  };
}
