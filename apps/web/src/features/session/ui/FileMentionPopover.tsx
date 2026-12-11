import { useEffect, useRef } from "react";
import { Loader2, Sparkles } from "lucide-react";
import type { ArtifactTemplateSummary } from "@shared/artifacts";
import { botAgentLabel, type Bot } from "@shared/bots";
import { BotTile } from "@/features/bots/BotTile";
import type { HarnessModels } from "@shared/models";
import { cn } from "@/shared/lib/utils";
import type { FuzzyFileResult, MentionOption } from "../hooks/useFileMention";

interface FileMentionPopoverProps {
  listId: string;
  optionId: (option: MentionOption) => string;
  options: readonly MentionOption[];
  selected: MentionOption | undefined;
  loading: boolean;
  query: string;
  onSelect: (option: MentionOption) => void;
  /** The model lists the picker reads, to name a bot's model as it does. */
  modelLists: readonly HarnessModels[];
}

const optionClass = (isSelected: boolean) =>
  cn(
    "control-interaction flex w-full items-start rounded-lg px-3 py-2 text-left",
    isSelected
      ? "bg-accent dark:bg-control-surface-pressed text-accent-foreground"
      : "hover:bg-accent/40"
  );

/** The Bots group, first in the `@` sheet and at most half of it: square tile, name and role, the agent muted. */
function BotOptions({
  options,
  selected,
  optionId,
  onSelect,
  modelLists,
}: Pick<FileMentionPopoverProps, "selected" | "optionId" | "onSelect" | "modelLists"> & {
  options: readonly { kind: "bot"; bot: Bot }[];
}) {
  return (
    <>
      <div className="text-foreground/80 shrink-0 px-4 py-3 text-sm font-medium">Bots</div>
      <div
        role="group"
        aria-label="Bots"
        className="max-h-[calc(var(--tray-cap)/2)] shrink-0 overflow-y-auto overscroll-contain px-2 pb-1"
      >
        {options.map((option) => {
          const { bot } = option;
          const isSelected = option === selected;
          const agent = botAgentLabel(bot, modelLists);
          return (
            <button
              type="button"
              key={bot.slug}
              role="option"
              tabIndex={-1}
              id={optionId(option)}
              aria-selected={isSelected}
              className={cn(optionClass(isSelected), "items-center gap-2.5")}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => onSelect(option)}
            >
              <BotTile mark={bot.mark} />
              <span className="truncate text-sm leading-tight font-medium">{bot.name}</span>
              <span
                className={cn(
                  "text-muted-foreground min-w-0 flex-1 truncate text-xs",
                  isSelected && "text-accent-foreground/60"
                )}
              >
                {bot.role}
              </span>
              {agent && <span className="text-muted-foreground/70 shrink-0 text-xs">{agent}</span>}
            </button>
          );
        })}
      </div>
    </>
  );
}

/** Extract the directory portion of a path, or empty string */
function getDirectory(path: string): string {
  const lastSlash = path.lastIndexOf("/");
  return lastSlash > 0 ? path.slice(0, lastSlash) : "";
}

/** Highlight matched substring in filename */
function highlightMatch(text: string, query: string) {
  if (!query) return text;

  const lowerText = text.toLowerCase();
  const lowerQuery = query.toLowerCase();
  const index = lowerText.indexOf(lowerQuery);

  if (index === -1) return text;

  return (
    <>
      {text.slice(0, index)}
      <span className="text-foreground font-medium">{text.slice(index, index + query.length)}</span>
      {text.slice(index + query.length)}
    </>
  );
}

function TemplateOptions({
  options,
  selected,
  optionId,
  onSelect,
  query,
}: Pick<FileMentionPopoverProps, "selected" | "optionId" | "onSelect" | "query"> & {
  options: readonly { kind: "template"; template: ArtifactTemplateSummary }[];
}) {
  return (
    <>
      <div className="text-foreground/80 shrink-0 px-4 py-3 text-sm font-medium">
        Artifact templates
      </div>
      <div
        role="group"
        aria-label="Artifact templates"
        className="max-h-[calc(var(--tray-cap)/2)] shrink-0 overflow-y-auto overscroll-contain px-2 pb-1"
      >
        {options.map((option) => {
          const { template } = option;
          const isSelected = option === selected;
          return (
            <button
              type="button"
              key={template.id}
              role="option"
              tabIndex={-1}
              id={optionId(option)}
              aria-selected={isSelected}
              className={cn(optionClass(isSelected), "items-center gap-2.5")}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => onSelect(option)}
            >
              <Sparkles
                className={cn(
                  "text-primary h-3.5 w-3.5 shrink-0",
                  isSelected && "text-accent-foreground"
                )}
              />
              <span className="shrink-0 font-mono text-xs leading-tight font-medium">
                @{highlightMatch(template.id, query)}
              </span>
              <span
                className={cn(
                  "text-muted-foreground min-w-0 flex-1 truncate text-xs",
                  isSelected && "text-accent-foreground/70"
                )}
              >
                {template.description}
              </span>
            </button>
          );
        })}
      </div>
    </>
  );
}

export function FileMentionPopover({
  listId,
  optionId,
  options,
  selected,
  loading,
  query,
  onSelect,
  modelLists,
}: FileMentionPopoverProps) {
  const listRef = useRef<HTMLDivElement>(null);
  const bots = options.filter((option) => option.kind === "bot");
  const templates = options.filter((option) => option.kind === "template");
  const files = options.filter((option) => option.kind === "file");

  // Auto-scroll selected item into view
  useEffect(() => {
    if (!listRef.current) return;
    const selectedEl = listRef.current.querySelector<HTMLElement>('[aria-selected="true"]');
    selectedEl?.scrollIntoView({ block: "nearest" });
  }, [selected]);

  return (
    // One list of all groups: the text box points at it, whichever of them has options.
    <div
      ref={listRef}
      className="flex min-h-0 flex-col"
      {...(options.length > 0 && {
        role: "listbox",
        id: listId,
        "aria-label": bots.length > 0 || templates.length > 0 ? "Mentions and files" : "Files",
      })}
    >
      {bots.length > 0 && (
        <BotOptions
          options={bots}
          selected={selected}
          optionId={optionId}
          onSelect={onSelect}
          modelLists={modelLists}
        />
      )}
      {templates.length > 0 && (
        <TemplateOptions
          options={templates}
          selected={selected}
          optionId={optionId}
          onSelect={onSelect}
          query={query}
        />
      )}
      <div className="text-foreground/80 shrink-0 px-4 py-3 text-sm font-medium">Files</div>

      {files.length === 0 ? (
        <div
          role="status"
          className="text-muted-foreground flex items-center gap-1.5 px-4 pb-4 text-xs"
        >
          {loading && <Loader2 className="h-3 w-3 animate-spin" />}
          {loading ? "Searching..." : query ? "No files found" : "Type to search files"}
        </div>
      ) : (
        <div
          role="group"
          aria-label="Files"
          className="min-h-0 overflow-y-auto overscroll-contain px-2 pb-2"
        >
          {files.map((option) => {
            const result: FuzzyFileResult = option.file;
            const dir = getDirectory(result.path);
            const isSelected = option === selected;

            return (
              <button
                type="button"
                key={result.path}
                role="option"
                tabIndex={-1}
                id={optionId(option)}
                aria-selected={isSelected}
                className={optionClass(isSelected)}
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => onSelect(option)}
              >
                <div className="min-w-0 flex-1">
                  <div className="flex min-w-0 items-center gap-2">
                    <span
                      className={cn(
                        "text-muted-foreground shrink-0 text-sm leading-none",
                        isSelected && "text-accent-foreground/65"
                      )}
                    >
                      @
                    </span>
                    <div className="truncate text-sm leading-tight font-medium">
                      {highlightMatch(result.name, query)}
                    </div>
                    {dir && (
                      <span
                        className={cn(
                          "text-muted-foreground min-w-0 truncate text-xs",
                          isSelected && "text-accent-foreground/60"
                        )}
                      >
                        {dir}
                      </span>
                    )}
                  </div>
                </div>
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}
