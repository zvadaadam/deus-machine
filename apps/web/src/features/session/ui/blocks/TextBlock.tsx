/** Assistant Markdown and the user’s text, inspection references and diff comments. */
import { Fragment, useMemo } from "react";
import { Layers } from "lucide-react";
import { splitMarkdownArtifactEmbeds } from "@shared/artifacts";
import { isBoardDeliveryText } from "@shared/boards";
import { CHAT_LINKS } from "@shared/workspace-link";
import { bubbleClass, type BubbleJoins } from "../bubble";
import type { MessageRole } from "@/shared/types";
import { useWorkspaceLinks } from "@/features/workspace/lib/useWorkspaceLinks";
import { ArtifactEmbedCard } from "@/features/artifacts";
import { ChatMarkdown } from "@/components/markdown";
import { cn } from "@/shared/lib/utils";
import { parseUserMessageReferences } from "../../lib/parseUserMessageReferences";
import { InspectElementPill } from "../InspectElementPill";
import { DiffCommentPill } from "../DiffCommentPill";
import { ArtifactCommentPill } from "../ArtifactCommentPill";
import { useSession } from "../../context";
import { ChatName } from "../SentFrom";
import { BotMentions } from "@/features/bots/BotMentions";

interface TextBlockProps {
  /** The markdown to render. Every caller holds a string: the engine's
   *  `TextPart.text`, or one of a user message's text parts. */
  block: string;
  role?: MessageRole;
  muted?: boolean;
  bubble?: BubbleJoins;
  streaming?: boolean;
}

/** The person's `@Name` tags of their bots as chips; the bots' list is read only for text with "@". */
const mentions = (text: string) => (text.includes("@") ? <BotMentions text={text} /> : text);

/** The person's words, with a chat's link as a chip that opens it. A chat not found here keeps its link. */
const words = (text: string) => {
  const pieces = text.split(CHAT_LINKS);
  return pieces.map((piece, i) => (
    <Fragment key={i}>
      {i % 3 === 0 && mentions(piece)}
      {i % 3 === 1 && <ChatName sessionId={pieces[i + 1]!} link={piece} />}
    </Fragment>
  ));
};

export function TextBlock({
  block: text,
  role = "assistant",
  muted = false,
  bubble,
  streaming = false,
}: TextBlockProps) {
  const { workspaceId, workspacePath, cloud } = useSession();

  const referenceSegments = useMemo(
    () =>
      role === "user" &&
      (text?.includes("<inspect") ||
        text?.includes("&lt;inspect") ||
        text?.includes("<diff-comment") ||
        text?.includes("<artifact-comment"))
        ? parseUserMessageReferences(text)
        : [],
    [role, text]
  );

  const links = useWorkspaceLinks(workspaceId, { cloud, folder: workspacePath });

  const assistantSegments = useMemo(() => {
    if (role !== "assistant" || !text || !/<artifact/i.test(text)) return null;
    const segments = splitMarkdownArtifactEmbeds(text, { streaming });
    return segments.some((seg) => seg.kind === "artifact") ? segments : null;
  }, [role, streaming, text]);

  if (!text || text.trim() === "") {
    return null;
  }

  // The person's own words stay as typed; a board post delivered here is Markdown the coordinator wrote for.
  if (role === "user" && !isBoardDeliveryText(text)) {
    return (
      <p
        className={cn(
          "text-base font-normal wrap-anywhere whitespace-pre-wrap",
          muted ? "text-text-secondary" : "text-foreground"
        )}
      >
        {referenceSegments.length
          ? referenceSegments.map((segment, i) => {
              if (segment.type === "text") return <span key={i}>{words(segment.text)}</span>;
              if (segment.type === "diff-comment")
                return <DiffCommentPill key={i} comment={segment.comment} />;
              if (segment.type === "artifact-comment")
                return <ArtifactCommentPill key={i} comment={segment.comment} />;
              return <InspectElementPill key={i} element={segment.element} />;
            })
          : words(text)}
      </p>
    );
  }

  // Pop interactive <artifact> cards outside chat bubbles so prose stays inside
  // calm bubbles while artifacts stand out cleanly at full width.
  if (assistantSegments) {
    const visibleSegments = assistantSegments.filter(
      (seg) => seg.kind === "artifact" || seg.text.trim().length > 0
    );
    if (visibleSegments.length === 0) return null;
    return (
      <div className="flex w-full min-w-0 flex-col gap-2">
        {visibleSegments.map((seg, index) => {
          if (seg.kind === "artifact") {
            if (!seg.id) {
              return (
                <div
                  key={`artifact-missing-${index}`}
                  className={cn(
                    "border-border bg-muted/60 text-muted-foreground inline-flex w-fit items-center gap-1.5 rounded-md border px-2.5 py-1 text-xs select-none",
                    bubble && "ml-1"
                  )}
                >
                  <Layers className="h-3 w-3 opacity-60" />
                  <span>Artifact unavailable</span>
                </div>
              );
            }
            return (
              <ArtifactEmbedCard
                key={`artifact-${seg.id}-${seg.version ?? "latest"}-${index}`}
                artifactId={seg.id}
                version={seg.version}
                className="my-0"
              />
            );
          }

          const segBubble = bubble
            ? {
                previous: index === 0 ? bubble.previous : false,
                next: index === visibleSegments.length - 1 ? bubble.next : false,
              }
            : undefined;

          return (
            <ChatMarkdown
              key={`md-${index}`}
              className={cn(
                "flex flex-col gap-1.5",
                muted && "opacity-60",
                segBubble
                  ? cn(
                      bubbleClass("assistant", segBubble),
                      "bg-agent-bubble overflow-x-auto [&_table]:break-normal [&_td_code]:wrap-anywhere"
                    )
                  : "px-2 py-1.5"
              )}
              streaming={streaming && index === visibleSegments.length - 1}
              {...links}
            >
              {seg.text}
            </ChatMarkdown>
          );
        })}
      </div>
    );
  }

  return (
    <ChatMarkdown
      className={cn(
        "flex flex-col gap-1.5",
        muted && "opacity-60",
        role === "user"
          ? "text-foreground wrap-anywhere"
          : bubble
            ? cn(
                bubbleClass("assistant", bubble),
                "bg-agent-bubble overflow-x-auto [&_table]:break-normal [&_td_code]:wrap-anywhere"
              )
            : "px-2 py-1.5"
      )}
      streaming={streaming}
      {...links}
    >
      {text}
    </ChatMarkdown>
  );
}
