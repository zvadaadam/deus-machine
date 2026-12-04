// The card of an `ask_bot` call: the bot's tile and name and the question; a refused call
// says why in one sentence.
import { DEFAULT_MARK, findBot } from "@shared/bots";
import { useBots } from "@/features/bots/api";
import { BotTile } from "@/features/bots/BotTile";
import { BaseToolRenderer } from "../components";
import type { ToolRendererProps } from "../../chat-types";
import { extractText } from "./shared";

/** A refusal's first sentence, not the harness's schema paragraph after it. */
const firstSentence = (text: string) => text.split(/(?<=[.!?])\s/)[0] ?? text;

/** `ask_bot`: the bot's tile and name; the question on one line, whole when opened. A refusal says its first sentence. */
export function AskBotToolRenderer({ toolUse, toolResult, isLoading }: ToolRendererProps) {
  const input = toolUse.input as { bot?: unknown; message?: unknown };
  const named = typeof input.bot === "string" ? input.bot.replace(/^@/, "") : "A bot";
  const message = typeof input.message === "string" ? input.message : "";
  const bot = findBot(useBots(), named);
  return (
    <BaseToolRenderer
      toolName={bot?.name ?? named}
      icon={<BotTile mark={bot?.mark ?? DEFAULT_MARK} className="size-3.5" />}
      toolUse={toolUse}
      toolResult={toolResult}
      isLoading={isLoading}
      showContentOnError
      // Closed, the question on one line, or a refusal's first sentence; open, either once, below.
      renderSummary={({ expanded }) =>
        expanded ? undefined : (
          <span className="text-muted-foreground">
            {toolResult?.is_error ? firstSentence(extractText(toolResult.content)) : message}
          </span>
        )
      }
      renderContent={({ toolResult: result }) => (
        <p className="text-muted-foreground px-2 pb-1 text-sm whitespace-pre-wrap">
          {result?.is_error ? firstSentence(extractText(result.content)) : message}
        </p>
      )}
    />
  );
}
