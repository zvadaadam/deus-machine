/**
 * BotDetail — one folder in the bots folder: who the bot is (its BOT.md), what it keeps (its
 * notes) and how it changed (each commit in its folder, with what it changed). Read only: the
 * person changes a bot by telling it in its chat, or by editing its files.
 */

import { useMemo, useState, type ReactNode } from "react";
import { AnimatePresence } from "framer-motion";
import { Check, ChevronRight, Copy } from "lucide-react";
import { parsePatchFiles } from "@pierre/diffs";
import { FileDiff } from "@pierre/diffs/react";
import { Button } from "@/components/ui";
import { Collapse } from "@/components/ui/collapse";
import type { BotChange, BotFile } from "@shared/api/bots";
import { DEFAULT_MARK, type Bot } from "@shared/bots";
import { HARNESSES, knownHarness } from "@shared/harnesses";
import { CATALOG_MODEL_LISTS, modelLabel } from "@shared/models";
import { useBotChange, useBotDetail } from "@/features/bots/api";
import { BotTile } from "@/features/bots/BotTile";
import { useDiffOptions } from "@/shared/lib/diffOptions";
import { abbreviatePath, formatTimeAgo } from "@/shared/lib/formatters";
import { useCopyToClipboard } from "@/shared/hooks/useCopyToClipboard";
import { cn } from "@/shared/lib/utils";
import type { StatusLabel } from "../lib/status";
import { AsideGroup, DetailPage, DetailSection, StatusText, type Crumb } from "./DetailPage";

/** BOT.md without its frontmatter: the page already shows what it says. */
const briefOf = (markdown: string) =>
  markdown.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, "").trim();
const ago = (at: number) => formatTimeAgo(new Date(at).toISOString());

export function BotDetail({
  slug,
  bot,
  skipped,
  trail,
  onBack,
}: {
  slug: string;
  /** The bot, or nothing for a folder Deus skips (`skipped` says why). */
  bot?: Bot;
  skipped?: string;
  trail: Crumb[];
  onBack: () => void;
}) {
  const detail = useBotDetail(slug);
  const { copy, copied } = useCopyToClipboard({ resetDelay: 1200 });
  const data = detail.data;
  const harness = bot && knownHarness(bot.harness);
  const status: StatusLabel = !bot
    ? { text: "Skipped", tone: "attention" }
    : bot.model
      ? { text: "Ready", tone: "ready" }
      : { text: "Needs a model", tone: "attention" };
  const problem = skipped
    ? `Deus skips this folder: ${skipped}.`
    : bot && !bot.model && harness
      ? `It needs a model line in its BOT.md: ${HARNESSES[harness].label} has no default one.`
      : undefined;

  return (
    <DetailPage
      trail={trail}
      onBack={onBack}
      icon={<BotTile mark={bot?.mark ?? DEFAULT_MARK} className="size-12" />}
      title={bot?.name ?? slug}
      byline={<span>{bot ? bot.role || "A bot" : "Not a bot"}</span>}
      actions={
        data && (
          <Button variant="outline" size="sm" onClick={() => void copy(data.folder)}>
            {copied ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
            Copy folder path
          </Button>
        )
      }
      facts={[
        { label: "Status", value: <StatusText status={status} /> },
        { label: "Agent", value: harness ? HARNESSES[harness].label : "—" },
        {
          label: "Model",
          value: bot?.model ? modelLabel(CATALOG_MODEL_LISTS, bot.harness, bot.model) : "—",
        },
        {
          label: "Last change",
          value: data?.history[0] ? ago(data.history[0].at) : data ? "None yet" : "…",
        },
      ]}
      aside={
        <>
          {data && (
            <AsideGroup title="Folder">
              <span className="text-text-tertiary font-mono text-[11px] break-all">
                {abbreviatePath(data.folder)}
              </span>
            </AsideGroup>
          )}
          {bot && (
            <AsideGroup title="Talk to it">
              <span className="text-text-tertiary leading-relaxed">
                Tag @{bot.name} in a chat, or open its chat from the bots button beside + in a
                workspace.
              </span>
            </AsideGroup>
          )}
          <AsideGroup title="How it changes">
            <span className="text-text-tertiary leading-relaxed">
              {bot
                ? "Tell it in its chat how to work from now on, or edit its BOT.md. Deus keeps each change after its turns."
                : "Fix its BOT.md and it joins your bots."}
            </span>
          </AsideGroup>
        </>
      }
    >
      {problem && (
        <div className="bg-destructive-tint text-destructive rounded-lg px-3 py-2.5 text-xs">
          {problem}
        </div>
      )}
      {detail.error && !data ? (
        <span className="text-text-muted text-xs">
          Couldn't read this folder. It may have been moved or removed.
        </span>
      ) : (
        <>
          <DetailSection title="BOT.md">
            <div className="border-border-subtle bg-bg-elevated/40 rounded-lg border px-5 py-4">
              {!data ? (
                <Placeholder />
              ) : !data.file ? (
                <span className="text-text-muted text-xs">
                  There is no BOT.md here that Deus can read.
                </span>
              ) : (
                // A bot's brief line by line, as its agent reads it; a skipped folder's whole file.
                <FileBody file={data.file} brief={!!bot} />
              )}
            </div>
          </DetailSection>

          <DetailSection title="Notes" count={data?.notes.length}>
            {!data ? (
              <Placeholder />
            ) : data.notes.length === 0 ? (
              <span className="text-text-muted text-xs">
                No notes yet. A bot writes one when it learns something it will need again.
              </span>
            ) : (
              <div className="flex flex-col">
                {data.notes.map((note) => (
                  <Disclosure
                    key={note.path}
                    title={<span className="truncate font-mono text-xs">{note.path}</span>}
                    meta={bytes(note.size)}
                  >
                    <FileBody file={note} />
                  </Disclosure>
                ))}
                {data.moreNotes && (
                  <span className="text-text-muted px-2 pt-2 text-xs">
                    More notes are in its folder.
                  </span>
                )}
              </div>
            )}
          </DetailSection>

          <DetailSection title="History" count={data?.history.length}>
            {!data ? (
              <Placeholder />
            ) : data.history.length === 0 ? (
              <span className="text-text-muted text-xs">
                No changes yet. Deus starts keeping them the first time the bot works.
              </span>
            ) : (
              <div className="flex flex-col">
                {data.history.map((change) => (
                  <Disclosure
                    key={change.hash}
                    title={<ChangeTitle change={change} />}
                    meta={ago(change.at)}
                  >
                    <ChangePatch slug={slug} hash={change.hash} />
                  </Disclosure>
                ))}
              </div>
            )}
          </DetailSection>
        </>
      )}
    </DetailPage>
  );
}

/** A file's text as written, with a line when only its start is shown. */
function FileBody({ file, brief }: { file: BotFile; brief?: boolean }) {
  return (
    <div className="flex flex-col gap-2">
      <pre
        className={cn(
          "text-text-secondary max-h-[420px] overflow-y-auto break-words whitespace-pre-wrap",
          brief ? "font-sans text-sm leading-relaxed" : "font-mono text-xs"
        )}
      >
        {brief ? briefOf(file.text) : file.text}
      </pre>
      {file.cut && (
        <span className="text-text-muted text-xs">
          Only its start is shown: it is {bytes(file.size)} in all.
        </span>
      )}
    </div>
  );
}

/** A row that opens what it holds below it. */
function Disclosure({
  title,
  meta,
  children,
}: {
  title: ReactNode;
  meta: string;
  children: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  return (
    <div className="flex flex-col">
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((value) => !value)}
        className="hover:bg-foreground/[0.03] -mx-2 flex min-w-0 items-center gap-2 rounded-lg px-2 py-2 text-left transition-colors"
      >
        <ChevronRight
          className={cn(
            "text-text-muted h-3.5 w-3.5 shrink-0 transition-transform",
            open && "rotate-90"
          )}
        />
        <span className="text-text-primary flex min-w-0 flex-1 items-center gap-2 text-sm">
          {title}
        </span>
        <span className="text-text-muted shrink-0 text-xs">{meta}</span>
      </button>
      <AnimatePresence initial={false}>
        {open && (
          <Collapse>
            <div className="pt-1 pb-3 pl-5.5">{children}</div>
          </Collapse>
        )}
      </AnimatePresence>
    </div>
  );
}

function ChangeTitle({ change }: { change: BotChange }) {
  return (
    <>
      {/* The files give way first; a long message ends in an ellipsis before the counts move. */}
      <span className="min-w-0 truncate">{change.message}</span>
      <span className="text-text-tertiary min-w-0 flex-1 truncate text-xs">
        {change.files.join(", ")}
      </span>
      <span className="shrink-0 font-mono text-xs">
        <span className="text-success">+{change.added}</span>{" "}
        <span className="text-destructive">−{change.removed}</span>
      </span>
    </>
  );
}

/** What one commit changed, file by file, drawn as the Changes tab draws a diff. */
function ChangePatch({ slug, hash }: { slug: string; hash: string }) {
  const change = useBotChange(slug, hash);
  const options = useDiffOptions();
  const files = useMemo(
    () => (change.data ? parsePatchFiles(change.data.patch).flatMap((patch) => patch.files) : []),
    [change.data]
  );
  if (change.error)
    return <span className="text-text-muted text-xs">Couldn't show this change.</span>;
  if (!change.data) return <Placeholder />;
  if (!files.length) return <span className="text-text-muted text-xs">It changed no text.</span>;
  return (
    <div className="flex flex-col gap-2">
      {files.map((file) => (
        <div
          key={file.name}
          className="diffs-theme border-border-subtle overflow-hidden rounded-lg border"
        >
          <FileDiff
            fileDiff={file}
            options={{ ...options, diffStyle: "unified", overflow: "wrap" }}
            disableWorkerPool
            style={{ height: "auto", overflow: "visible" }}
          />
        </div>
      ))}
    </div>
  );
}

function Placeholder() {
  return (
    <div className="flex flex-col gap-2">
      {[72, 96, 60].map((width) => (
        <div
          key={width}
          className="bg-bg-elevated h-3 animate-pulse rounded"
          style={{ width: `${width}%` }}
        />
      ))}
    </div>
  );
}

const bytes = (size: number) =>
  size < 1024
    ? `${size} B`
    : size < 1024 * 1024
      ? `${Math.round(size / 1024)} KB`
      : `${(size / 1024 / 1024).toFixed(1)} MB`;
