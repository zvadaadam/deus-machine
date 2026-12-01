// In a bot's chat, under the question it was asked: the asking chat's conversation, folded,
// as plain muted text.
import { AnimatePresence } from "framer-motion";
import { SPEAKERS, type BotAsk } from "@shared/bot-messages";
import { Collapse } from "@/components/ui/collapse";
import { useTranscriptFold } from "../lib/openChat";

export function AttachedConversation({
  messageId,
  conversation,
}: {
  messageId: string;
  conversation: BotAsk["conversation"];
}) {
  const [open, toggle] = useTranscriptFold("message", `${messageId}:conversation`);
  return (
    <div className="flex w-full flex-col items-end">
      <button
        type="button"
        onClick={toggle}
        aria-expanded={open}
        className="text-text-tertiary hover:text-text-secondary px-1 text-xs transition-colors"
      >
        Conversation attached
      </button>
      <AnimatePresence initial={false}>
        {open && (
          <Collapse key="conversation" className="w-full">
            <div className="text-text-tertiary flex flex-col gap-2 px-2 py-1.5 text-sm whitespace-pre-wrap">
              {conversation.map(({ speaker, text }, index) => (
                <p key={index}>
                  <span className="font-medium">{SPEAKERS[speaker]}:</span> {text}
                </p>
              ))}
            </div>
          </Collapse>
        )}
      </AnimatePresence>
    </div>
  );
}
