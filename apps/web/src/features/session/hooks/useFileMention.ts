/**
 * useFileMention — Detects `@` trigger in textarea and drives fuzzy file search
 *
 * Watches the current input value and cursor position to detect when the user
 * types `@` to start a file mention. Extracts the search query (text after @)
 * and asks the backend for fuzzy file search results.
 *
 * Returns state and handlers that the MessageInput and FileMentionPopover consume.
 */

import { useState, useCallback, useRef, useEffect, useMemo } from "react";
import { api } from "@shared/api";
import type { ArtifactTemplateSummary } from "@shared/artifacts";
import type { Bot } from "@shared/bots";
import type { FileMatch } from "@shared/types/files";
import { call } from "@/platform/ws";

export type FuzzyFileResult = FileMatch;

interface UseFileMentionOptions {
  /** Current textarea value */
  value: string;
  /** Workspace ID for the backend file search endpoint */
  workspaceId: string | null;
  /** Callback to update the textarea value after inserting a mention */
  onChange: (newValue: string) => void;
  /**
   * When provided, selecting a file adds a structured mention via this callback
   * instead of inserting `@path ` text inline. The `@query` the user typed is
   * removed from the textarea, and the file is surfaced as a pill above it.
   */
  onAddMention?: (result: FuzzyFileResult) => void;
  /** Bots listed before the files (Experimental: Bots). */
  bots?: readonly Bot[];
  /** Enabled artifact templates listed in the `@` sheet. */
  artifactTemplates?: readonly ArtifactTemplateSummary[];
}

interface UseFileMentionReturn {
  /** Whether the mention popover should be open */
  isOpen: boolean;
  /** The search query extracted from text after @ */
  query: string;
  /** Whether a search is in progress */
  loading: boolean;
  /** What the sheet lists: the bots matching the query first, then the files. */
  options: readonly MentionOption[];
  /** The highlighted option (keyboard navigation). */
  selected: MentionOption | undefined;
  select: (option: MentionOption) => void;
  /** Call to dismiss the popover */
  dismiss: () => void;
  /** Attach to textarea's onKeyDown for arrow/enter/escape handling */
  handleKeyDown: (e: React.KeyboardEvent<HTMLTextAreaElement>) => boolean;
  /** Attach to textarea's onSelect/onClick to track cursor position */
  handleCursorChange: (e: React.SyntheticEvent<HTMLTextAreaElement>) => void;
}

/** One row of the `@` sheet. */
export type MentionOption =
  | { kind: "bot"; bot: Bot }
  | { kind: "template"; template: ArtifactTemplateSummary }
  | { kind: "file"; file: FuzzyFileResult };

/** An option's stable value, for its element id. */
export const mentionValue = (option: MentionOption) =>
  option.kind === "bot"
    ? `bot:${option.bot.slug}`
    : option.kind === "template"
      ? `tpl:${option.template.id}`
      : option.file.path;

/**
 * Find the @ trigger position relative to the cursor.
 * Returns the index of @ if the cursor is inside an @mention, or -1.
 *
 * An @mention is active when:
 * - There's an `@` character before the cursor
 * - The `@` is either at position 0 or preceded by whitespace
 * - No whitespace between `@` and cursor (the query is a single "word")
 */
export function findMentionTrigger(value: string, cursorPos: number): number {
  // Search backwards from cursor for @
  const beforeCursor = value.slice(0, cursorPos);

  // Find the last @ before cursor
  const atIndex = beforeCursor.lastIndexOf("@");
  if (atIndex === -1) return -1;

  // @ must be at start of input or preceded by whitespace/newline
  if (atIndex > 0 && !/\s/.test(value[atIndex - 1])) return -1;

  // Text between @ and cursor must not contain spaces (single token query)
  const queryText = value.slice(atIndex + 1, cursorPos);
  if (/\s/.test(queryText)) return -1;

  return atIndex;
}

export function useFileMention({
  value,
  workspaceId,
  onChange,
  onAddMention,
  bots: allBots,
  artifactTemplates: allTemplates,
}: UseFileMentionOptions): UseFileMentionReturn {
  const [isOpen, setIsOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [results, setResults] = useState<FuzzyFileResult[]>([]);
  const [loading, setLoading] = useState(false);
  const [selectedIndex, setSelectedIndex] = useState(0);
  const [cursorPos, setCursorPos] = useState(0);

  // Track the @ trigger position for replacement on selection
  const triggerIndexRef = useRef(-1);

  // Debounce timer for search
  const searchTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // Monotonic search ID — discard results from stale HTTP calls when the user
  // types faster than the debounce + HTTP round-trip (e.g. "@fo" → "@foo").
  const searchIdRef = useRef(0);

  // Track cursor position changes
  const handleCursorChange = useCallback((e: React.SyntheticEvent<HTMLTextAreaElement>) => {
    const textarea = e.currentTarget;
    setCursorPos(textarea.selectionStart);
  }, []);

  // Detect @mention trigger whenever value or cursor changes
  useEffect(() => {
    const atIndex = findMentionTrigger(value, cursorPos);

    if (atIndex >= 0 && workspaceId) {
      triggerIndexRef.current = atIndex;
      const newQuery = value.slice(atIndex + 1, cursorPos);
      setQuery(newQuery);
      setIsOpen(true);
      setSelectedIndex(0);
    } else {
      setIsOpen(false);
      setQuery("");
      triggerIndexRef.current = -1;
    }
  }, [value, cursorPos, workspaceId]);

  // Search when query changes (debounced)
  useEffect(() => {
    if (!isOpen || !workspaceId) {
      setResults([]);
      return;
    }

    // Clear previous timer
    if (searchTimerRef.current) {
      clearTimeout(searchTimerRef.current);
    }

    setLoading(true);

    // Bump search ID so in-flight HTTP calls from earlier keystrokes are discarded
    const currentSearchId = ++searchIdRef.current;

    // Debounce search by 80ms to avoid hammering the backend on every keystroke
    // Empty query is sent immediately (no debounce) to show default files fast
    const delay = query ? 80 : 0;

    searchTimerRef.current = setTimeout(async () => {
      try {
        const searchResults = await call(api.fileSearch, { workspaceId, query, limit: 15 });
        // Only apply results if this is still the latest search
        if (searchIdRef.current !== currentSearchId) return;
        setResults(searchResults);
        setSelectedIndex(0);
      } catch (err) {
        if (searchIdRef.current !== currentSearchId) return;
        console.error("[useFileMention] Search failed:", err);
        setResults([]);
      } finally {
        if (searchIdRef.current === currentSearchId) {
          setLoading(false);
        }
      }
    }, delay);

    return () => {
      if (searchTimerRef.current) {
        clearTimeout(searchTimerRef.current);
      }
    };
  }, [query, isOpen, workspaceId]);

  // Select a file: either add as a structured pill (pill mode) or insert inline text
  const selectFile = useCallback(
    (filePath: string) => {
      const atIndex = triggerIndexRef.current;
      if (atIndex === -1) return;

      const before = value.slice(0, atIndex);
      const after = value.slice(cursorPos);

      if (onAddMention) {
        // Pill mode: remove the @query the user typed, surface mention above input.
        // Derive the result from filePath directly — the results array may have
        // mutated between render and click (async search), so find() can miss.
        // Falling back to a synthesized result guarantees we never clear the
        // @query without also surfacing a pill.
        const fromResults = results.find((r) => r.path === filePath);
        const result = fromResults ?? {
          path: filePath,
          name: filePath.split("/").pop() || filePath,
          score: 0,
        };
        onAddMention(result);
        const newValue = before + after;
        const newCursorPos = before.length;
        setCursorPos(newCursorPos);
        onChange(newValue);
      } else {
        // Text mode: insert @filepath inline (legacy behavior)
        const mention = `@${filePath} `;
        const newValue = before + mention + after;
        // Update cursorPos BEFORE onChange so the detection effect (which depends
        // on [value, cursorPos]) sees the new cursor after the mention. Without
        // this, cursorPos stays stale and findMentionTrigger re-detects the @
        // inside the inserted text, immediately reopening the popover.
        const newCursorPos = before.length + mention.length;
        setCursorPos(newCursorPos);
        onChange(newValue);
      }

      setIsOpen(false);
      setQuery("");
      triggerIndexRef.current = -1;
    },
    [value, cursorPos, onChange, onAddMention, results]
  );

  const bots = useMemo(() => {
    const key = query.toLowerCase();
    return isOpen && allBots
      ? allBots.filter((bot) => bot.name.toLowerCase().includes(key) || bot.slug.includes(key))
      : [];
  }, [allBots, isOpen, query]);

  const templates = useMemo(() => {
    const key = query.toLowerCase();
    return isOpen && allTemplates
      ? allTemplates.filter(
          (tpl) => tpl.id.toLowerCase().includes(key) || tpl.description.toLowerCase().includes(key)
        )
      : [];
  }, [allTemplates, isOpen, query]);

  // A bot or artifact template inserts `@Name ` inline.
  const selectInlineTag = useCallback(
    (name: string) => {
      const atIndex = triggerIndexRef.current;
      if (atIndex === -1) return;
      const mention = `@${name} `;
      const before = value.slice(0, atIndex);
      setCursorPos(before.length + mention.length);
      onChange(before + mention + value.slice(cursorPos));
      setIsOpen(false);
      setQuery("");
      triggerIndexRef.current = -1;
    },
    [value, cursorPos, onChange]
  );

  const options = useMemo<MentionOption[]>(
    () => [
      ...bots.map((bot) => ({ kind: "bot" as const, bot })),
      ...templates.map((template) => ({ kind: "template" as const, template })),
      ...results.map((file) => ({ kind: "file" as const, file })),
    ],
    [bots, templates, results]
  );
  const select = useCallback(
    (option: MentionOption) =>
      option.kind === "bot"
        ? selectInlineTag(option.bot.name)
        : option.kind === "template"
          ? selectInlineTag(option.template.id)
          : selectFile(option.file.path),
    [selectInlineTag, selectFile]
  );

  // Dismiss the popover
  const dismiss = useCallback(() => {
    setIsOpen(false);
    setQuery("");
    triggerIndexRef.current = -1;
  }, []);

  // Keyboard navigation for the popover
  // Returns true if the event was handled (caller should preventDefault)
  const handleKeyDown = useCallback(
    (e: React.KeyboardEvent<HTMLTextAreaElement>): boolean => {
      if (!isOpen) return false;
      if (e.key === "Escape") {
        dismiss();
        return true;
      }
      const total = options.length;
      if (total === 0) return false;

      switch (e.key) {
        case "ArrowDown":
          setSelectedIndex((prev) => Math.min(prev + 1, total - 1));
          return true;
        case "ArrowUp":
          setSelectedIndex((prev) => Math.max(prev - 1, 0));
          return true;
        case "Tab":
        case "Enter": {
          // Don't consume Cmd+Enter (that's "send message")
          if (e.metaKey || e.ctrlKey) return false;
          const option = options[selectedIndex];
          if (option) select(option);
          return true;
        }
        default:
          return false;
      }
    },
    [isOpen, options, selectedIndex, select, dismiss]
  );

  return {
    isOpen,
    query,
    loading,
    options,
    selected: options[selectedIndex],
    select,
    dismiss,
    handleKeyDown,
    handleCursorChange,
  };
}
