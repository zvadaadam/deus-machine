import {
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type ComponentProps,
  type KeyboardEvent,
} from "react";
import { Glide } from "@/components/ui/glide";
import { findMentionTrigger } from "@/features/session/hooks/useFileMention";
import { isImeComposing } from "@/shared/lib/keyboard";
import { filterChoices, insertInto, mentionKey, type MentionChoice } from "./mentions";
import { useWorkspaceMark } from "./WorkspaceChip";
import { useBoardWorkspace } from "./workspaces";

/** A workspace to mention, with how it stands now. */
function MentionRow({ choice, ...props }: { choice: MentionChoice } & ComponentProps<"button">) {
  const { icon, label } = useWorkspaceMark(useBoardWorkspace(choice.id));
  return (
    <button
      type="button"
      role="option"
      tabIndex={-1}
      {...props}
      className="control-interaction flex w-full items-center gap-2 rounded-lg px-3 py-2 text-left text-sm pointer-coarse:min-h-11 [&>svg]:size-3.5 [&>svg]:shrink-0"
    >
      {icon}
      <span className="min-w-0 truncate">{choice.name}</span>
      <span className="text-text-muted ml-auto shrink-0 text-xs">{label}</span>
    </button>
  );
}

/** `@` in the board's box: the trigger, the filtered workspaces, the keyboard and the inserted `@name`. */
export function useWorkspaceMention(
  draft: string,
  setDraft: (value: string) => void,
  choices: readonly MentionChoice[],
  maxLength: number
) {
  const textarea = useRef<HTMLTextAreaElement>(null);
  const [cursor, setCursor] = useState(0);
  const [focused, setFocused] = useState(false);
  // Escape closes the list until the next edit or caret move, as in the chat composer.
  const [changes, setChanges] = useState(0);
  const [closedAt, setClosedAt] = useState<number>();
  const [highlight, setHighlight] = useState({ query: "", index: 0 });
  const caret = useRef<number>(undefined);
  const listId = useId();
  const optionId = (id: string) => `${listId}-${id}`;

  const at = findMentionTrigger(draft, cursor);
  const open = focused && at >= 0 && closedAt !== changes;
  const query = open ? draft.slice(at + 1, cursor) : "";
  const results = open ? filterChoices(choices, query) : [];
  const index =
    highlight.query === query ? Math.min(highlight.index, Math.max(results.length - 1, 0)) : 0;

  // A controlled value moves the caret to the end. Put it after what was inserted.
  useLayoutEffect(() => {
    if (caret.current === undefined) return;
    textarea.current?.setSelectionRange(caret.current, caret.current);
    caret.current = undefined;
  }, [draft]);

  /** Insert as typing would: nothing when it would pass the box's limit. */
  const replace = (start: number, end: number, text: string) => {
    const next = insertInto(draft, start, end, text, maxLength);
    if (next === undefined) return false;
    caret.current = start + text.length;
    setCursor(caret.current);
    setChanges((n) => n + 1);
    setDraft(next);
    return true;
  };
  const pick = (choice: MentionChoice) => replace(at, cursor, `@${choice.name} `);
  const track = ({ selectionStart }: HTMLTextAreaElement) => {
    setCursor(selectionStart);
    setChanges((n) => n + 1);
  };

  return {
    open,
    query,
    results,
    index,
    pick,
    optionId,
    highlight: (next: number) => setHighlight({ query, index: next }),
    /** The `@` button: close an open list, or start a mention at the caret (after a space when it follows a word). */
    toggle() {
      if (open) return setClosedAt(changes);
      const el = textarea.current;
      const start = el?.selectionStart ?? draft.length;
      const lead = start > 0 && !/\s/.test(draft[start - 1]!) ? " " : "";
      el?.focus();
      replace(start, el?.selectionEnd ?? start, lead + "@");
    },
    textareaProps: {
      ref: textarea,
      onFocus: () => setFocused(true),
      onBlur: () => setFocused(false),
      onSelect: (event: { currentTarget: HTMLTextAreaElement }) => track(event.currentTarget),
      "aria-controls": results.length ? listId : undefined,
      "aria-activedescendant": results[index] && optionId(results[index].id),
    },
    listId,
    track,
    /** True when the list took the key. A Tab whose pick does not fit moves focus as usual. */
    onKeyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
      if (!open || isImeComposing(event)) return false;
      switch (mentionKey(event, results.length)) {
        case "close":
          setClosedAt(changes);
          return true;
        case "down":
        case "up": {
          const step = event.key === "ArrowDown" ? 1 : -1;
          setHighlight({ query, index: (index + step + results.length) % results.length });
          return true;
        }
        case "pick":
          return pick(results[index]!) || event.key === "Enter";
        default:
          return false;
      }
    },
  };
}

export function WorkspaceMentionList({
  mention: { listId, optionId, results, index, query, highlight, pick },
}: {
  mention: ReturnType<typeof useWorkspaceMention>;
}) {
  const list = useRef<HTMLDivElement>(null);
  // Keys scroll the highlighted row into view; a row the pointer highlights stays where it is.
  const pointerRow = useRef<Element | null>(null);
  useEffect(() => {
    const row = list.current?.querySelector('[aria-selected="true"]');
    if (row !== pointerRow.current) row?.scrollIntoView({ block: "nearest" });
    pointerRow.current = null;
  }, [index, query]);
  return (
    <>
      <div className="text-foreground/80 shrink-0 px-4 py-3 text-sm font-medium">
        Workspaces on this board
      </div>
      {results.length === 0 ? (
        <p role="status" className="text-muted-foreground px-4 pb-4 text-xs">
          {query ? "No workspace matches" : "No workspaces on this board yet"}
        </p>
      ) : (
        <div
          ref={list}
          role="listbox"
          id={listId}
          aria-label="Workspaces on this board"
          className="relative isolate min-h-0 overflow-y-auto overscroll-contain px-2 pb-2"
        >
          <Glide
            follow="aria-selected"
            className="bg-accent dark:bg-control-surface-pressed rounded-lg"
          />
          {results.map((choice, i) => (
            <MentionRow
              key={choice.id}
              choice={choice}
              id={optionId(choice.id)}
              aria-selected={i === index}
              onPointerMove={(event) => {
                if (event.pointerType !== "touch" && i !== index) {
                  pointerRow.current = event.currentTarget;
                  highlight(i);
                }
              }}
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => pick(choice)}
            />
          ))}
        </div>
      )}
    </>
  );
}
