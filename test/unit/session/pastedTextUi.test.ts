import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { classifyPastedText, serializePastedTextTag } from "@shared/pasted-text";
import { SessionProvider } from "@/features/session/context";
import { returnContentToComposer } from "@/features/session/lib/returnToComposer";
import {
  composerStore,
  sessionComposerActions,
} from "@/features/session/store/sessionComposerStore";
import { MessageItem } from "@/features/session/ui/MessageItem";
import type { Message } from "@/shared/types";

vi.mock("@/platform/ws/useRuntimeClient", () => ({
  useRuntimeClient: () => ({ call: vi.fn() }),
}));

vi.mock("@/shared/hooks/use-mobile", () => ({
  useIsMobile: () => false,
}));

function makeUserMessage(text: string): Message {
  return {
    id: "echo-turn-1",
    session_id: "sess-1",
    seq: 1,
    role: "user",
    turn_id: "turn-1",
    sent_at: "2026-12-11T10:00:00.000Z",
    model: "sonnet",
    parts: [
      {
        id: "echo-turn-1-0",
        type: "text",
        text,
        messageId: "echo-turn-1",
        sessionId: "sess-1",
        status: "completed",
      },
    ],
  };
}

describe("Workspace Chat pasted-text UI, store, and queue restoration", () => {
  beforeEach(() => {
    sessionComposerActions.discard("sess-edit");
    sessionComposerActions.discard("board:b1");
  });

  it("renders sent user bubbles with compact clickable chips instead of raw XML or walls of text", () => {
    const log = [
      "TypeError: Cannot read properties of undefined (reading 'id')",
      ...Array.from({ length: 20 }, (_, i) => `    at frame${i} (src/ui/Row.tsx:${i + 10}:5)`),
    ].join("\n");
    const meta = classifyPastedText(log);
    const wire = `${serializePastedTextTag({ ...meta, content: log })}\n\nPlease inspect this error`;
    const queryClient = new QueryClient();

    const html = renderToStaticMarkup(
      createElement(
        QueryClientProvider,
        { client: queryClient },
        createElement(
          SessionProvider,
          {
            sessionId: "sess-1",
            sessionStatus: "idle",
            workspaceId: "ws-1",
            subagentMessages: new Map(),
          },
          createElement(MessageItem, { message: makeUserMessage(wire) })
        )
      )
    );

    expect(html).toContain(">LOG<");
    expect(html).toContain("TypeError: Cannot read properties");
    expect(html).toContain("21 lines");
    expect(html).toContain("Please inspect this error");
    // Raw tag markup and stack body must not dump directly into the sent bubble
    expect(html).not.toContain("&lt;pasted-text");
    expect(html).not.toContain("at frame15");
  });

  it("restores inline <pasted-text> tags back into staged composer chips on Edit Queued Message", async () => {
    const store = composerStore();
    const log = "ERROR: Connection refused\n" + "    at connect (net.ts:10)\n".repeat(16);
    const meta = classifyPastedText(log);
    const wire = `${serializePastedTextTag({ ...meta, content: log })}\n\nRetry with backoff`;

    await returnContentToComposer("sess-edit", wire, store);

    const state = store.getState().pendingContent["sess-edit"];
    expect(state?.draft).toBe("Retry with backoff");
    expect(state?.pastedTexts).toHaveLength(1);
    expect(state?.pastedTexts[0]?.content).toBe(log);
  });

  it("supports updatePastedText and tracks pastedTextIds across beginSubmission / finishSubmission", () => {
    const store = composerStore();
    sessionComposerActions.addPastedText("board:b1", "Initial log\n".repeat(16));
    const pasteId = store.getState().pendingContent["board:b1"]!.pastedTexts[0]!.id;

    const firstPostId = sessionComposerActions.beginSubmission("board:b1", "");
    // Editing staged paste (even same-length middle-of-content edit) invalidates previous failed submission id
    const base = `${"A".repeat(80)}foo${"Z".repeat(80)}`;
    sessionComposerActions.updatePastedText("board:b1", pasteId, base);
    const midPostId = sessionComposerActions.beginSubmission("board:b1", "");
    sessionComposerActions.updatePastedText(
      "board:b1",
      pasteId,
      `${"A".repeat(80)}bar${"Z".repeat(80)}`
    );
    const secondPostId = sessionComposerActions.beginSubmission("board:b1", "");
    expect(midPostId).not.toBe(firstPostId);
    expect(secondPostId).not.toBe(midPostId);

    // Adding another paste while sending is preserved when the first submission finishes
    sessionComposerActions.addPastedText("board:b1", "Second paste\n".repeat(16));
    expect(sessionComposerActions.finishSubmission("board:b1", secondPostId)).toBe(true);
    const remaining = store.getState().pendingContent["board:b1"]!.pastedTexts;
    expect(remaining).toHaveLength(1);
    expect(remaining[0]!.content).toContain("Second paste");
  });

  it("preserves paste edits made while a board post submission is still in flight while clearing unchanged pastes", () => {
    const store = composerStore();
    sessionComposerActions.addPastedText("board:b1", "Original log line\n".repeat(16));
    sessionComposerActions.addPastedText("board:b1", "Unchanged log line\n".repeat(16));
    const [editedPaste, unchangedPaste] = store.getState().pendingContent["board:b1"]!.pastedTexts;

    const postId = sessionComposerActions.beginSubmission("board:b1", "Check this");
    // User edits the first staged paste before the board mutation ACK arrives
    const edited = "Edited log line\n".repeat(16);
    sessionComposerActions.updatePastedText("board:b1", editedPaste!.id, edited);

    expect(sessionComposerActions.finishSubmission("board:b1", postId)).toBe(true);
    const remaining = store.getState().pendingContent["board:b1"]!.pastedTexts;
    expect(remaining).toHaveLength(1);
    expect(remaining[0]!.id).toBe(editedPaste!.id);
    expect(remaining[0]!.content).toBe(edited);
    expect(remaining.some((p) => p.id === unchangedPaste!.id)).toBe(false);
  });
});
